import type { ProductPolicy } from "./planning";
import { parseImageSlots } from "./image-prompts";
import type { ContentLength } from "./contracts";
import {
  checkMedicalRules,
  medicalCheckText,
  medicalFindingIssue,
} from "../clinic/medical-rules";

/**
 * 생성 본문 결정론 QA — LLM 없이 검사 가능한 하드게이트와 실측치.
 *
 * v2 계약(§10) 중 이번 증분에서 기계 판정 가능한 부분만 담당한다:
 *   · 금지 표현(팩트북 restrictions 안의 인용구) — 하드게이트
 *   · 자사 제품 비중 상한·CTA 상한 — 하드게이트 (실측치 병기)
 *   · 타겟 질문 커버리지 — 어휘 근사라 오탐 위험이 있어 경고만
 * 근거 추적(Claim Ledger)·품질 점수는 Evidence Pack 도입 후로 미룬다.
 * 링크 안전성은 assertSafeGeneratedMarkdown 이 이미 막는다.
 */

export interface ContentQaIssue {
  code:
    | "forbidden_expression"
    | "product_share_exceeded"
    | "product_mention_forbidden"
    | "cta_limit_exceeded"
    | "question_not_covered"
    | "unverified_brand_number"
    | "source_citation_missing"
    | "hook_missing"
    | "summary_section_missing"
    | "faq_section_missing"
    | "image_slot_missing"
    | "image_count_below_target"
    | "content_depth_insufficient"
    | "medical_violation"
    | "medical_advisory"
    | "brand_name_missing"
    | "competitor_name_present"
    | "image_prompt_forbidden"
    | "blocked_title";
  message: string;
}

/** 근거 텍스트에서 확인되지 않은 브랜드 인접 수치 — 검수 체크리스트의 단위. */
export interface UnverifiedNumberClaim {
  /** 수치+단위 원문 (예: "21.1%", "26년 연속") */
  claim: string;
  /** 수치가 등장한 unit 의 발췌 (검수자가 위치를 찾는 용도) */
  excerpt: string;
}

export interface ContentQaMeasured {
  /** 실질 unit 글자 수 기준 자사 중심 비중(%) — 브랜드 용어 포함 unit 근사. */
  product_share_percent: number | null;
  cta_count: number;
  covered_questions: number;
  total_questions: number;
}

export interface ContentQaResult {
  hard_failures: ContentQaIssue[];
  warnings: ContentQaIssue[];
  measured: ContentQaMeasured;
  /**
   * 브랜드 인접 unit 에서 나온, 근거 텍스트에 없는 수치 목록.
   * 하드게이트가 아니다 — 검수자가 이 목록만 확인하고, 맞는 수치는
   * 팩트북으로 승격해 다음 생성부터 근거 있는 재료로 쓴다.
   */
  unverified_numbers: UnverifiedNumberClaim[];
  /**
   * 의료광고 LLM 판정까지 거쳤는가. medicalChecks 동기 QA 는 false, runClinicContentQa 만 true.
   * 규칙만 통과한 결과가 전체 통과처럼 보이지 않게 한다. 의료 점검을 켜지 않았으면 없다.
   */
  medical_llm_judged?: boolean;
}

export interface ContentQaInput {
  markdown: string;
  /** 브랜드명·별칭·제품명 — unit 을 "자사 중심"으로 분류하는 기준. */
  brandTerms: readonly string[];
  /** 팩트북 restrictions 원문 항목. */
  restrictions: readonly string[];
  /** 전략 planner 의 제품 정책. 없으면 비중·CTA 게이트는 건너뛴다. */
  policy: ProductPolicy | null;
  /** 타겟 질문 본문 목록 (커버리지 경고용). */
  questionTexts: readonly string[];
  /** CTA 로 취급할 승인 링크 (공식 사이트 등). */
  allowedExternalUrls: readonly string[];
  /** 금지 표현만 추가로 검사할 텍스트 (제목·요약) — 비중 계산엔 안 들어간다. */
  auxiliaryText?: string;
  /**
   * 수치 검증의 근거 텍스트 — 지식 패킷 context + 팩트북 전문(미확정 포함).
   * 여기 등장하는 수치는 근거 있는 것으로 보고, 없으면 브랜드 인접 unit 에
   * 한해 unverified_brand_number 경고를 낸다. 비우면 수치 검사는 건너뛴다.
   */
  factReferenceText?: string;
  /** 있으면 이 중 하나가 본문(마무리 블록·이미지 캡션 제외)에 있어야 한다. 병원 글 전용. */
  requiredBrandNames?: readonly string[];
  /** 본문·auxiliaryText 에 나오면 안 되는 등록 경쟁 병원명. 띄어쓰기는 무시한다. */
  forbiddenCompetitorNames?: readonly string[];
  /** 이미지 자리 최소 개수 하드게이트 기준 — 없으면 medium 기준을 쓴다. */
  contentLength?: ContentLength;
  /**
   * true 면 의료광고 결정론 규칙을 본문·auxiliaryText·imagePromptTexts 에 적용한다. 동기·무과금이다.
   * 이것만으로는 발행할 수 없다(medical_llm_judged: false). 발행 경로는
   * lib/clinic/medical-check.ts 의 runClinicContentQa 와 assertMedicalJudged 를 쓴다.
   */
  medicalChecks?: boolean;
  /** medicalChecks 일 때 함께 점검할 이미지 생성 프롬프트. */
  imagePromptTexts?: readonly string[];
}

const QUOTE_PATTERN = /['"‘“]([^'"’”\n]{1,40})['"’”]/g;

/**
 * restrictions 항목 안의 인용구를 기계 검사 가능한 금지 용어로 추출한다.
 * 예) "'치료', '완치' 등 의료 효능 단정 표현 금지" → ["치료", "완치"]
 * 인용구 없는 서술형 항목은 모델 프롬프트로만 전달되고 여기선 건너뛴다.
 */
export function extractForbiddenTerms(
  restrictions: readonly string[],
): string[] {
  const terms = new Set<string>();
  for (const entry of restrictions) {
    for (const match of entry.matchAll(QUOTE_PATTERN)) {
      const term = match[1]?.trim();
      if (term && term.length >= 2) terms.add(term);
    }
  }
  return Array.from(terms);
}

interface ContentUnit {
  text: string;
  chars: number;
}

/**
 * 본문을 실질 content unit(문단·리스트 항목·표 행)으로 쪼갠다.
 * 헤딩과 표 구분선은 unit 이 아니다.
 */
export function splitContentUnits(markdown: string): ContentUnit[] {
  const units: ContentUnit[] = [];
  const blocks = markdown.split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    const first = lines[0];
    if (/^#{1,6}\s/.test(first)) {
      // 헤딩 블록 — 헤딩 뒤에 붙은 본문 줄만 unit 으로 남긴다.
      lines.shift();
    }
    if (lines.length === 0) continue;
    const isTable = lines.every((line) => line.startsWith("|"));
    const isList = lines.every((line) => /^(?:[-*+]|\d+\.)\s/.test(line));
    if (isTable) {
      for (const line of lines) {
        if (/^\|[\s:|-]+\|$/.test(line)) continue; // 구분선
        const text = line.replace(/\|/g, " ").trim();
        if (text) units.push({ text, chars: text.length });
      }
    } else if (isList) {
      for (const line of lines) {
        const text = line.replace(/^(?:[-*+]|\d+\.)\s+/, "").trim();
        if (text) units.push({ text, chars: text.length });
      }
    } else {
      const text = lines.join(" ");
      units.push({ text, chars: text.length });
    }
  }
  return units;
}

function normalizeForMatch(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ko-KR");
}

function tokenize(value: string): string[] {
  return normalizeForMatch(value)
    .split(/[^0-9a-z가-힣]+/u)
    .filter((token) => token.length >= 2);
}

const QUESTION_STOPWORDS = new Set([
  "어떤", "어떻게", "무엇", "뭐가", "뭔가", "인가요", "한가요", "있나요",
  "되나요", "좋은", "괜찮은", "추천", "제품", "브랜드", "사용", "정말",
  "제일", "가장", "그리고", "해서", "해도", "요즘", "중에", "중에서",
]);

function questionCovered(question: string, bodyNormalized: string): boolean {
  const tokens = tokenize(question).filter(
    (token) => !QUESTION_STOPWORDS.has(token),
  );
  if (tokens.length === 0) return true;
  const hits = tokens.filter((token) => bodyNormalized.includes(token)).length;
  return hits / tokens.length >= 0.5;
}

function countCtas(
  markdown: string,
  allowedExternalUrls: readonly string[],
): number {
  // CTA 근사치 = 승인된 외부 URL(공식 사이트·소스)로 향하는 링크 수.
  // 내부(/) 링크는 내부 링크 정책이라 CTA 로 세지 않는다.
  let count = 0;
  const hosts = new Set(
    allowedExternalUrls
      .map((url) => {
        try {
          return new URL(url).host;
        } catch {
          return "";
        }
      })
      .filter(Boolean),
  );
  const linkPattern = /\[[^\]\n]*]\(([^)\n]*)\)/g;
  for (const match of markdown.matchAll(linkPattern)) {
    const href = match[1]?.trim() ?? "";
    try {
      if (hosts.has(new URL(href).host)) count += 1;
    } catch {
      // 내부 경로 링크
    }
  }
  return count;
}

/**
 * 수치+단위 패턴 — 브랜드 주장에 흔한 단위만 잡는다.
 * 연도 표기("2024년")는 잡지 않고, 주장 성격이 뚜렷한 "년 연속/년간/년째"만
 * 잡는다. 후행 한글 가드는 "1회사", "3배송" 같은 우연 일치를 막는다.
 */
const NUMBER_CLAIM_PATTERN =
  /\d{1,3}(?:,\d{3})*(?:\.\d+)?[^\S\r\n]*(?:%|퍼센트|년\s*연속|년간|년째|개월|만\s*원|억\s*원|천\s*원|시간(?!대)|호점|개국|위(?![치험염내장암산궤경벽])|회(?![사원의])|배(?![송달터])|점(?![검포주]))/gu;

/** 텍스트에서 수치 주장 후보를 추출한다 (검사·테스트 공용). */
export function extractNumberClaims(text: string): string[] {
  return Array.from(text.matchAll(NUMBER_CLAIM_PATTERN), (match) =>
    match[0].trim(),
  );
}

function normalizeClaimKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replace(/[\s,]+/g, "");
}

function collectUnverifiedNumbers(args: {
  brandUnits: readonly ContentUnit[];
  auxiliaryText: string | undefined;
  brandTerms: readonly string[];
  factReferenceText: string | undefined;
}): UnverifiedNumberClaim[] {
  const reference = normalizeClaimKey(args.factReferenceText ?? "");
  if (!reference) return [];
  const sources: ContentUnit[] = [...args.brandUnits];
  if (args.auxiliaryText) {
    const auxNormalized = normalizeForMatch(args.auxiliaryText);
    if (args.brandTerms.some((term) => auxNormalized.includes(normalizeForMatch(term)))) {
      sources.push({ text: args.auxiliaryText, chars: args.auxiliaryText.length });
    }
  }
  const seen = new Set<string>();
  const result: UnverifiedNumberClaim[] = [];
  for (const unit of sources) {
    for (const claim of extractNumberClaims(unit.text)) {
      const key = normalizeClaimKey(claim);
      if (seen.has(key) || reference.includes(key)) continue;
      seen.add(key);
      result.push({
        claim,
        excerpt:
          unit.text.length > 100 ? `${unit.text.slice(0, 100)}…` : unit.text,
      });
    }
  }
  return result;
}

/**
 * "~에 따르면", "연구 결과", "조사 결과" 같은 권위 인용 표현 — 이 표현을 쓰면서
 * 기관명+연도 출처를 괄호나 "출처:" 로 밝히지 않으면 무근거 인용으로 본다.
 * 브랜드 인접 수치의 사실 검증(unverified_brand_number)과는 관심사가 다르다 —
 * 저건 "맞는 수치인가"를 보고 경고만 낸다. 이건 "인용 형식을 갖췄는가"를 보고 하드게이트다.
 */
const AUTHORITY_CITATION_TRIGGER =
  /(?:연구\s*결과|조사\s*결과|통계에\s*따르면|보고서에\s*따르면|[가-힣A-Za-z0-9]+에\s*따르면)/u;
const SOURCE_ATTRIBUTION_PATTERN = /(?:출처\s*[:：]|\([^()]*\d{4}[^()]*\))/u;

function collectMissingCitations(units: readonly ContentUnit[]): ContentUnit[] {
  return units.filter(
    (unit) =>
      AUTHORITY_CITATION_TRIGGER.test(unit.text) &&
      !SOURCE_ATTRIBUTION_PATTERN.test(unit.text),
  );
}

const HEADING_PATTERN = /^(#{2,3})\s+(.*)$/gm;

/**
 * 토스식 구조 결정론 검사 (v4) — 훅·3줄 요약·FAQ·이미지 자리.
 * 마크다운 텍스트만으로 판단 가능한 항목만 하드게이트로 다룬다.
 * runContentQa 와 별개 함수다 — 정책/수치 QA(runContentQa)와 형식 QA(이 함수)는
 * 관심사가 달라 독립적으로 테스트한다. 두 결과를 합치려면 runFullContentQa 를 쓴다.
 */
// 분량별 최소 이미지 자리 개수(표지 포함). "정확히 N곳" 프롬프트 지시만으로는
// 실제로 미달하는 사례가 관측돼(2026-08-10) QA 하드게이트로 승격했다.
const MIN_IMAGE_SLOTS_BY_LENGTH: Record<ContentLength, number> = {
  short: 2,
  medium: 4,
  long: 5,
};

export function checkTossStructure(
  markdown: string,
  contentLength: ContentLength = "medium",
): {
  hard: ContentQaIssue[];
  warnings: ContentQaIssue[];
} {
  const hard: ContentQaIssue[] = [];
  const warnings: ContentQaIssue[] = [];
  const trimmed = markdown.trim();

  const firstHeadingIndex = trimmed.search(/^#{1,6}\s/m);
  const leadText = (
    firstHeadingIndex === -1 ? trimmed : trimmed.slice(0, firstHeadingIndex)
  ).trim();
  if (leadText.length < 15) {
    hard.push({
      code: "hook_missing",
      message:
        "본문이 훅(공감형 도입 문단) 없이 바로 헤딩으로 시작합니다. 첫 헤딩 앞에 15자 이상의 도입 문단을 넣으세요.",
    });
  }

  const headings = Array.from(trimmed.matchAll(HEADING_PATTERN)).map(
    (match) => match[2].trim(),
  );

  if (!headings.some((heading) => heading.includes("3줄 요약"))) {
    hard.push({
      code: "summary_section_missing",
      message: `"OO 3줄 요약" H2 섹션이 없습니다. 훅 다음, 본문 섹션 앞에 3줄 요약을 넣으세요.`,
    });
  }

  if (
    !headings.some(
      (heading) => heading.includes("자주 묻는 질문") || /\bFAQ\b/i.test(heading),
    )
  ) {
    hard.push({
      code: "faq_section_missing",
      message: `"자주 묻는 질문" H2 섹션이 없습니다. 결론 직전에 FAQ 섹션을 넣으세요.`,
    });
  }

  // "3줄 요약"·FAQ 는 형식상 항상 있는 고정 섹션이라 하위주제로 세지 않는다.
  // 그 외 본문 H2(H3는 제외 — 하위주제 단위는 H2)가 3개 미만이면 AI가 구간별로
  // 인용하기 어려운 뭉텅이 본문으로 본다.
  const bodyH2Headings = Array.from(
    trimmed.matchAll(/^##\s+(.*)$/gm),
    (match) => match[1].trim(),
  ).filter(
    (heading) =>
      !heading.includes("3줄 요약") &&
      !heading.includes("자주 묻는 질문") &&
      !/\bFAQ\b/i.test(heading),
  );
  if (bodyH2Headings.length < 3) {
    hard.push({
      code: "content_depth_insufficient",
      message: `본문 섹션(H2)이 ${bodyH2Headings.length}개뿐입니다("3줄 요약"·FAQ 제외, 최소 3개 필요). 서로 다른 하위주제로 섹션을 나누어 추가하세요.`,
    });
  }

  const imageSlots = parseImageSlots(trimmed);
  if (imageSlots.length === 0) {
    hard.push({
      code: "image_slot_missing",
      message:
        "이미지 자리 표시(〔이미지: 캡션〕)가 하나도 없습니다. 표지 1곳은 반드시 본문 첫 줄에 넣으세요.",
    });
  } else {
    const minSlots = MIN_IMAGE_SLOTS_BY_LENGTH[contentLength];
    if (imageSlots.length < minSlots) {
      hard.push({
        code: "image_count_below_target",
        message: `이미지 자리가 ${imageSlots.length}곳뿐입니다(표지 포함 목표 ${minSlots}곳). 글의 흐름에 맞는 실사 이미지 자리를 ${
          minSlots - imageSlots.length
        }곳 더 추가하세요. 비교·데이터는 이미지가 아니라 표로 표현하고, 이미지는 실제 사용 장면 등 서사에만 씁니다.`,
      });
    }
  }

  return { hard, warnings };
}

function compactForMatch(value: string): string {
  return normalizeForMatch(value).replace(/\s+/g, "");
}

/** 병원 글의 이름 규칙: 우리 병원 이름은 본문에 있어야 하고, 등록 경쟁 병원 이름은 어디에도 없어야 한다. */
function clinicNameIssues(input: ContentQaInput): ContentQaIssue[] {
  const issues: ContentQaIssue[] = [];
  const required = (input.requiredBrandNames ?? [])
    .map(compactForMatch)
    .filter(Boolean);
  const bodyOnly = compactForMatch(input.markdown.replace(/〔[^〕\n]*〕/g, ""));
  if (required.length > 0 && !required.some((name) => bodyOnly.includes(name))) {
    issues.push({
      code: "brand_name_missing",
      message: `본문에 병원 이름 '${input.requiredBrandNames?.[0]}'이(가) 없습니다. 확인된 사실을 설명하는 문단에 병원 이름을 자연스럽게 넣으세요.`,
    });
  }
  // 경쟁 병원명이 우리 이름의 일부면 구분할 수 없으므로 그 이름만 면제한다. 우리 이름을 먼저 지우면
  // 우리 키워드를 포함한 경쟁 병원명(예: 키워드 'AB', 경쟁 'AB의원 지점')까지 지워져 놓친다.
  const own = [...(input.requiredBrandNames ?? []), ...input.brandTerms]
    .map(compactForMatch)
    .filter((term) => term.length >= 2);
  const haystack = compactForMatch(`${input.markdown}\n${input.auxiliaryText ?? ""}`);
  for (const name of input.forbiddenCompetitorNames ?? []) {
    const compact = compactForMatch(name);
    if (compact.length < 2 || own.some((term) => term.includes(compact))) continue;
    if (haystack.includes(compact)) {
      issues.push({
        code: "competitor_name_present",
        message: `다른 병원 이름 '${name}'이(가) 글에 있습니다. 다른 병원을 언급하거나 비교하지 말고 해당 내용을 지우세요.`,
      });
    }
  }
  return issues;
}

export function runContentQa(input: ContentQaInput): ContentQaResult {
  const hard: ContentQaIssue[] = [];
  const warnings: ContentQaIssue[] = [];
  const bodyNormalized = normalizeForMatch(input.markdown);

  const forbiddenScanText =
    bodyNormalized +
    (input.auxiliaryText ? `\n${normalizeForMatch(input.auxiliaryText)}` : "");
  const forbidden = extractForbiddenTerms(input.restrictions);
  const violated = forbidden.filter((term) =>
    forbiddenScanText.includes(normalizeForMatch(term)),
  );
  for (const term of violated) {
    hard.push({
      code: "forbidden_expression",
      message: `금지 표현 '${term}'이(가) 본문에 있습니다. 해당 표현과 같은 취지의 단정을 제거하세요.`,
    });
  }

  const units = splitContentUnits(input.markdown);
  const totalChars = units.reduce((sum, unit) => sum + unit.chars, 0);
  const brandTerms = input.brandTerms
    .map((term) => normalizeForMatch(term.trim()))
    .filter((term) => term.length >= 2);
  let brandChars = 0;
  const brandUnits: ContentUnit[] = [];
  for (const unit of units) {
    const normalized = normalizeForMatch(unit.text);
    if (brandTerms.some((term) => normalized.includes(term))) {
      brandChars += unit.chars;
      brandUnits.push(unit);
    }
  }
  const sharePercent =
    totalChars > 0 && brandTerms.length > 0
      ? Math.round((brandChars / totalChars) * 100)
      : null;

  const ctaCount = countCtas(input.markdown, input.allowedExternalUrls);

  if (input.policy) {
    if (input.policy.maxPercent === 0) {
      if (sharePercent !== null && sharePercent > 0) {
        hard.push({
          code: "product_mention_forbidden",
          message:
            "확인된 자사 근거가 없는데 자사 제품 중심 내용이 있습니다. 자사 제품 고유 주장·사용법 단락을 제거하세요.",
        });
      }
      if (ctaCount > 0) {
        hard.push({
          code: "cta_limit_exceeded",
          message: "확인된 자사 근거가 없으므로 CTA(공식 사이트 링크)를 제거하세요.",
        });
      }
    } else {
      if (sharePercent !== null && sharePercent > input.policy.maxPercent) {
        hard.push({
          code: "product_share_exceeded",
          message: `자사 제품 중심 비중 실측 ${sharePercent}%가 상한 ${input.policy.maxPercent}%를 넘습니다. 일반 정보 단락을 늘리거나 제품 단락을 줄이세요.`,
        });
      }
      if (ctaCount > input.policy.ctaMax) {
        hard.push({
          code: "cta_limit_exceeded",
          message: `CTA(공식 사이트 링크) ${ctaCount}회가 상한 ${input.policy.ctaMax}회를 넘습니다.`,
        });
      }
    }
  }

  hard.push(...clinicNameIssues(input));

  for (const unit of collectMissingCitations(units)) {
    const excerpt =
      unit.text.length > 80 ? `${unit.text.slice(0, 80)}…` : unit.text;
    hard.push({
      code: "source_citation_missing",
      message: `"${excerpt}" — 인용·통계 표현에 기관명과 연도를 포함한 출처 표기가 없습니다. "(출처: 기관명, 연도)" 형식으로 근거를 함께 쓰거나, 근거가 없으면 해당 서술을 제거하세요.`,
    });
  }

  let covered = 0;
  for (const question of input.questionTexts) {
    if (questionCovered(question, bodyNormalized)) {
      covered += 1;
    } else {
      warnings.push({
        code: "question_not_covered",
        message: `타겟 질문이 본문에서 충분히 다뤄지지 않았을 수 있습니다: "${question}"`,
      });
    }
  }

  const unverifiedNumbers = collectUnverifiedNumbers({
    brandUnits,
    auxiliaryText: input.auxiliaryText,
    brandTerms,
    factReferenceText: input.factReferenceText,
  });
  for (const entry of unverifiedNumbers) {
    warnings.push({
      code: "unverified_brand_number",
      message: `브랜드 관련 수치 '${entry.claim}'의 근거가 팩트북·지식에 없습니다. 확인 후 팩트북에 승격하거나 본문에서 제거하세요.`,
    });
  }

  return {
    hard_failures: hard,
    warnings,
    measured: {
      product_share_percent: sharePercent,
      cta_count: ctaCount,
      covered_questions: covered,
      total_questions: input.questionTexts.length,
    },
    unverified_numbers: unverifiedNumbers,
  };
}

/** 정책/수치 QA(runContentQa) + 토스식 형식 QA(checkTossStructure) 합성. 생성 라우트 전용. */
export function runFullContentQa(input: ContentQaInput): ContentQaResult {
  const base = runContentQa(input);
  const structure = checkTossStructure(input.markdown, input.contentLength);
  const medical = input.medicalChecks ? medicalRuleIssues(input) : EMPTY_MEDICAL;
  return {
    ...base,
    hard_failures: [...base.hard_failures, ...structure.hard, ...medical.hard],
    warnings: [...base.warnings, ...structure.warnings, ...medical.warnings],
    ...(input.medicalChecks ? { medical_llm_judged: false } : {}),
  };
}

const EMPTY_MEDICAL = { hard: [], warnings: [] };

/** 의료 점검이 보는 텍스트. 규칙과 LLM 이 같은 범위를 보게 하는 단일 지점이다. */
export function medicalTextOf(input: ContentQaInput): string {
  return medicalCheckText({
    summary: input.auxiliaryText,
    markdown: input.markdown,
    imagePrompts: input.imagePromptTexts,
  });
}

function medicalRuleIssues(input: ContentQaInput): {
  hard: ContentQaIssue[];
  warnings: ContentQaIssue[];
} {
  const text = medicalTextOf(input);
  const hard: ContentQaIssue[] = [];
  const warnings: ContentQaIssue[] = [];
  for (const finding of checkMedicalRules(text)) {
    const { blocking, issue } = medicalFindingIssue(finding);
    (blocking ? hard : warnings).push(issue);
  }
  return { hard, warnings };
}

/** 하드게이트 실패를 1회 자동 수정용 지시문으로 직렬화한다. */
export function qaFixInstructions(result: ContentQaResult): string {
  return [
    "자동 QA에서 다음 하드게이트 위반이 발견되었습니다. 지적된 항목만 고치고, 제목·유형·목차 구조·나머지 내용은 유지하세요.",
    ...result.hard_failures.map((issue, index) => `${index + 1}. ${issue.message}`),
  ].join("\n");
}

/** 1회 자동 수정 후에도 하드게이트가 남았을 때 — 담당자에게 돌려보낸다. */
export class ContentQaGateError extends Error {
  readonly code = "content_generation_failed_quality_gate";

  constructor(readonly qa: ContentQaResult) {
    super(
      `generated content failed quality gate: ${qa.hard_failures
        .map((issue) => issue.code)
        .join(", ")}`,
    );
    this.name = "ContentQaGateError";
  }
}
