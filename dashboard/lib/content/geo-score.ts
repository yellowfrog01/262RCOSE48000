/**
 * 콘텐츠 초안 GEO 점수기 — apps/geo-studio/lib/geo-scorer.ts 포팅.
 *
 * LLM 호출 없는 결정론적 패턴 검사. 10개 서브점수(0~10) 가중평균 → 0~100.
 * 클라이언트에서 편집 중 실시간 재계산되므로 순수 함수만 둔다 (fs/서버 의존 금지).
 */

export type GeoScoreLevel = "strong" | "ok" | "weak";

export interface GeoScoringContext {
  brandName: string;
  /** KB의 결정 정의 statement — 없으면 null */
  canonicalDefinition: string | null;
  /** 일반 인증 키워드 + 브랜드 KB의 인증·수상명 */
  certificationKeywords: string[];
}

export interface GeoSubScore {
  key: string;
  label: string;
  /** 0–10 */
  value: number;
  why: string;
  /** value < 8 일 때의 구체 개선 제안 */
  fix?: string;
}

export interface GeoScoreResult {
  /** 0–100 가중 종합 */
  overall: number;
  level: GeoScoreLevel;
  subScores: GeoSubScore[];
  /** 영향 큰 순 상위 개선 항목 */
  topFixes: string[];
}

export const GENERIC_CERTIFICATION_KEYWORDS = [
  "그린스타",
  "KC 인증",
  "KC 필증",
  "식약처",
  "GMP",
  "ISO 9001",
  "ISO",
  "CE",
  "CES",
  "한국경영인증원",
  "특허",
  "혁신상",
  "제조허가",
];

const SPECIFIC_NUMBER_RE =
  /\d{4}\s*년|\d+\s*(개|건|%|만|억|kg|cm|m|mm|일|주|개월|시간|분|초|호|차|단계|등급)/g;
const TABLE_LINE_RE = /^\s*\|.+\|\s*$/m;
const INTERNAL_LINK_RE = /\[[^\]]+\]\(\/[^)]+\)/g;
const H2_BLOCK_RE = /^##\s+(.+)$/gm;
const FAQ_HEADING_RE = /Q\d?\.|자주\s*받는|자주\s*묻는|FAQ/i;

function scoreCanonicalDefinition(body: string, ctx: GeoScoringContext): GeoSubScore {
  const def = ctx.canonicalDefinition ?? "";
  const aliasMatch =
    Boolean(ctx.brandName) &&
    body.includes(ctx.brandName) &&
    (body.includes("브랜드") || body.includes("서비스") || body.includes("플랫폼"));
  let value = 0;
  let why = "결정 정의가 본문에 보이지 않습니다.";
  if (def && body.includes(def.slice(0, 25))) {
    value = 10;
    why = "브랜드 지식의 결정 정의가 본문에 그대로 인용되어 있습니다.";
  } else if (aliasMatch) {
    value = 6;
    why = "결정 정의 비슷한 문장은 있지만, 공식 정의와 정확히 일치하지는 않습니다.";
  }
  return {
    key: "canonical",
    label: "결정 정의",
    value,
    why,
    fix:
      value < 8
        ? `첫 단락 또는 마지막 단락에 브랜드 지식의 결정 정의를 그대로 인용해 주세요${def ? `: "${def}"` : " (브랜드 지식에 정의를 먼저 등록해 주세요)"}`
        : undefined,
  };
}

function scoreStructureH2(body: string): GeoSubScore {
  const count = (body.match(H2_BLOCK_RE) ?? []).length;
  let value = 0;
  let why = "";
  if (count === 0) {
    value = 0;
    why = "H2 헤딩이 하나도 없습니다. AI가 단락 구조를 파악하기 어렵습니다.";
  } else if (count < 3) {
    value = 4;
    why = `H2 헤딩이 ${count}개 — 너무 적습니다. 인용 친화 구조는 3~7개입니다.`;
  } else if (count <= 7) {
    value = 10;
    why = `H2 헤딩 ${count}개 — 인용 친화 범위(3~7)에 있습니다.`;
  } else {
    value = 7;
    why = `H2 헤딩 ${count}개 — 너무 많습니다. 어떤 H2가 핵심인지 분산됩니다.`;
  }
  return {
    key: "h2",
    label: "구조 (H2 수)",
    value,
    why,
    fix:
      value < 8
        ? count === 0
          ? "본문에 `## 제목` 형식의 H2를 3~5개 추가하세요."
          : count < 3
            ? "H2를 3~5개로 늘려 주세요. AI 답변은 단락별로 인용 단위를 잡습니다."
            : "H2를 5~6개로 줄이는 게 더 잘 인용됩니다."
        : undefined,
  };
}

function scoreTable(body: string): GeoSubScore {
  const hasTable = TABLE_LINE_RE.test(body);
  return {
    key: "table",
    label: "비교 표",
    value: hasTable ? 10 : 3,
    why: hasTable
      ? "비교형 마크다운 표가 있습니다. 'A vs B' 질문에 인용 확률이 높습니다."
      : "비교 표가 없습니다.",
    fix: hasTable
      ? undefined
      : "비교 항목 3~5개로 마크다운 표 1개 추가 권장. 'A vs B' 질문 답변에 강합니다.",
  };
}

function scoreSpecificNumbers(body: string): GeoSubScore {
  const count = (body.match(SPECIFIC_NUMBER_RE) ?? []).length;
  let value = 0;
  let why = "";
  if (count >= 8) {
    value = 10;
    why = `구체 숫자 ${count}건 — 충분합니다. 검증 가능한 데이터가 많을수록 AI 신뢰가 올라갑니다.`;
  } else if (count >= 5) {
    value = 7;
    why = `구체 숫자 ${count}건 — 보통. 1~2개 더 인용하면 좋습니다.`;
  } else if (count >= 2) {
    value = 4;
    why = `구체 숫자 ${count}건 — 부족합니다.`;
  } else {
    value = 1;
    why = "구체 숫자가 거의 없습니다. AI는 '좋다', '유명하다' 같은 표현은 인용하지 않습니다.";
  }
  return {
    key: "numbers",
    label: "구체 숫자 인용",
    value,
    why,
    fix:
      value < 8
        ? "인증 연도, 누적 판매 수량, 특허 건수 같은 근거 있는 수치를 본문에 추가하세요."
        : undefined,
  };
}

function scoreCertificationMentions(body: string, ctx: GeoScoringContext): GeoSubScore {
  const keywords = Array.from(
    new Set([...GENERIC_CERTIFICATION_KEYWORDS, ...ctx.certificationKeywords]),
  ).filter(Boolean);
  const hits = keywords.filter((keyword) => body.includes(keyword));
  const value = Math.min(10, hits.length * 3);
  return {
    key: "certs",
    label: "인증·수상 언급",
    value,
    why:
      hits.length > 0
        ? `인증 키워드 ${hits.length}개 언급 (${hits.slice(0, 5).join(", ")})`
        : `${ctx.brandName}의 인증·수상 정보가 본문에 없습니다.`,
    fix:
      value < 8
        ? "브랜드 지식의 인증·수상 항목을 가져와 근거 단락에 인용하세요."
        : undefined,
  };
}

function scoreInternalLinks(body: string): GeoSubScore {
  const count = (body.match(INTERNAL_LINK_RE) ?? []).length;
  let value = 0;
  let why = "";
  if (count >= 2) {
    value = 10;
    why = `내부 링크 ${count}개 — 충분합니다.`;
  } else if (count === 1) {
    value = 6;
    why = "내부 링크 1개 — 회사 소개/제품 목록 같은 도착지를 1개 더 추가하면 좋습니다.";
  } else {
    value = 2;
    why = "내부 링크가 없습니다. AI 답변에서 우리 사이트로 이어질 다음 동선이 없습니다.";
  }
  return {
    key: "links",
    label: "내부 링크",
    value,
    why,
    fix: value < 8 ? "회사 소개·제품 목록·관련 글 같은 내부 경로(/로 시작)로 2개 이상 링크하세요." : undefined,
  };
}

function scoreLength(body: string): GeoSubScore {
  const chars = body.replace(/\s+/g, "").length;
  let value = 0;
  let why = "";
  if (chars < 500) {
    value = 2;
    why = `${chars}자 — 너무 짧습니다. AI 답변에서 단순 요약 정도로만 쓰입니다.`;
  } else if (chars < 1200) {
    value = 6;
    why = `${chars}자 — 보통. 한국어 GEO 글은 1500~3500자가 효율이 좋습니다.`;
  } else if (chars <= 4000) {
    value = 10;
    why = `${chars}자 — 적절. 단락 인용으로 쓰이기 좋은 분량입니다.`;
  } else {
    value = 7;
    why = `${chars}자 — 다소 깁니다. AI는 4000자 이상에서는 일부만 인용합니다.`;
  }
  return {
    key: "length",
    label: "글 분량",
    value,
    why,
    fix:
      value < 8
        ? chars < 1200
          ? "현재 분량의 1.5~2배로 늘려 페르소나별 단락 또는 상세 비교를 추가하세요."
          : "마지막 1~2개 H2를 압축하거나 별도 글로 분리하세요."
        : undefined,
  };
}

function scoreFaq(body: string): GeoSubScore {
  const hasFaq = FAQ_HEADING_RE.test(body);
  return {
    key: "faq",
    label: "FAQ / Q&A 섹션",
    value: hasFaq ? 10 : 3,
    why: hasFaq
      ? "Q&A 형식 섹션이 있습니다. AI 답변에서 가장 자주 인용되는 패턴입니다."
      : "Q&A 섹션이 없습니다.",
    fix: hasFaq ? undefined : "`## 자주 받는 질문` 또는 `### Q1. ___` 형식으로 3~5개 질문 추가 권장.",
  };
}

function scoreBrandFrequency(body: string, ctx: GeoScoringContext): GeoSubScore {
  const name = ctx.brandName.trim();
  const count = name
    ? (body.match(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length
    : 0;
  let value = 0;
  let why = "";
  if (count === 0) {
    value = 0;
    why = "브랜드명이 본문에 한 번도 안 나옵니다.";
  } else if (count <= 2) {
    value = 5;
    why = `브랜드명 ${count}회 — 다소 부족합니다.`;
  } else if (count <= 7) {
    value = 10;
    why = `브랜드명 ${count}회 — 자연스러운 빈도입니다.`;
  } else {
    value = 5;
    why = `브랜드명 ${count}회 — 너무 많습니다. AI는 키워드 반복을 감지합니다.`;
  }
  return {
    key: "brand-freq",
    label: "브랜드명 빈도",
    value,
    why,
    fix:
      value < 8
        ? count <= 2
          ? "브랜드명을 본문 곳곳에 3~7회 자연스럽게 배치하세요."
          : "브랜드명을 5~6회로 줄이고, 대신 제품 카테고리 단어로 다양화하세요."
        : undefined,
  };
}

function scoreTldr(summary: string | undefined): GeoSubScore {
  const label = "한 줄 요약";
  if (!summary || summary.length < 30) {
    return {
      key: "tldr",
      label,
      value: 1,
      why: "한 줄 요약이 없거나 너무 짧습니다.",
      fix: "요약 필드에 50~250자로 핵심 결론 + 차별점을 적어 주세요. AI가 가장 먼저 잡아가는 단락입니다.",
    };
  }
  if (summary.length > 500) {
    return {
      key: "tldr",
      label,
      value: 6,
      why: `요약 ${summary.length}자 — 너무 깁니다.`,
      fix: "요약을 250자 이내로 압축하세요.",
    };
  }
  return {
    key: "tldr",
    label,
    value: 10,
    why: `요약 ${summary.length}자 — 적절합니다.`,
  };
}

const WEIGHTS: Record<string, number> = {
  canonical: 15,
  numbers: 15,
  certs: 12,
  h2: 10,
  table: 10,
  faq: 10,
  tldr: 10,
  length: 8,
  "brand-freq": 5,
  links: 5,
};

export function scoreGeoContent(
  body: string,
  ctx: GeoScoringContext,
  summary?: string,
): GeoScoreResult {
  const subScores: GeoSubScore[] = [
    scoreCanonicalDefinition(body, ctx),
    scoreSpecificNumbers(body),
    scoreCertificationMentions(body, ctx),
    scoreStructureH2(body),
    scoreTable(body),
    scoreFaq(body),
    scoreTldr(summary),
    scoreLength(body),
    scoreBrandFrequency(body, ctx),
    scoreInternalLinks(body),
  ];

  const totalWeight = subScores.reduce((acc, s) => acc + (WEIGHTS[s.key] ?? 0), 0);
  const weightedSum = subScores.reduce((acc, s) => acc + s.value * (WEIGHTS[s.key] ?? 0), 0);
  const overall = Math.round((weightedSum / totalWeight) * 10);
  const level: GeoScoreLevel = overall >= 80 ? "strong" : overall >= 60 ? "ok" : "weak";

  const topFixes = subScores
    .filter((s) => s.fix && s.value < 8)
    .sort(
      (a, b) =>
        (WEIGHTS[b.key] ?? 0) * (10 - b.value) - (WEIGHTS[a.key] ?? 0) * (10 - a.value),
    )
    .slice(0, 5)
    .map((s) => `${s.label}: ${s.fix}`);

  return { overall, level, subScores, topFixes };
}
