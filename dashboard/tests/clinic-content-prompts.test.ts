import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  blockFixFeedback,
  clinicGuidance,
  reviewFixInstructions,
  reviewNotesOf,
} from "../lib/clinic/content-batch";
import type { ClinicContentQaResult } from "../lib/clinic/medical-check";
import type { ContentItem } from "../lib/content/contracts";
import { contentSystemPrompt, generateContentDraft } from "../lib/content/generation";
import type { ContentKnowledgePacket } from "../lib/content/knowledge";
import { assemblePlanContext } from "../lib/content/plan-context";
import { generateContentPlan, planSystemPrompt } from "../lib/content/plan-generation";
import { qaFixInstructions } from "../lib/content/qa";

// 변경 전(2026-11-16, 작업 6 시작 시점) 문자열의 sha256. 기본 경로는 이 값에서 한 바이트도 달라지면 안 된다.
const DEFAULT_SYSTEM_SHA256 = "61cbcf6b7a2057f4836bf915c3d0b4858c8ba9142e3115bc3c8309774419aca1";
const DEFAULT_PLAN_SYSTEM_SHA256 = "cd62452c31f37e0328c084373140286a7cd80fd533d0b62e729527ce9b5d6d2c";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type Params = Anthropic.MessageCreateParamsNonStreaming;

/** system 을 받아 두고 정해진 응답을 돌려주는 대역. */
function capturingClient(text: string) {
  const calls: Params[] = [];
  const client = {
    messages: {
      stream(params: Params) {
        calls.push(params);
        return {
          async finalMessage() {
            return {
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
              usage: { input_tokens: 10, output_tokens: 10 },
            } as unknown as Anthropic.Message;
          },
        };
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const KNOWLEDGE = {
  brandName: "예시의원",
  context: "{}",
  allowedExternalUrls: [],
  officialUrl: "",
  hash: "h",
  factbookConfirmed: true,
  restrictions: [],
  brandTerms: ["예시의원"],
  factReferenceText: "",
} as ContentKnowledgePacket;

const ITEM = {
  id: "i",
  title: "감기",
  topic: "감기",
  goal: "목표",
  content_type: "guide",
  length: "medium",
  summary: "",
  body_markdown: "",
  target_axis: "",
} as ContentItem;

const DRAFT_JSON = JSON.stringify({ title: "제목", summary: "요약", body_markdown: "본문" });

const systemOf = (params: Params) => params.system as string;

test("기본 경로 시스템 프롬프트·계획 프롬프트는 변경 전과 바이트 단위로 같다", async () => {
  assert.equal(sha256(contentSystemPrompt()), DEFAULT_SYSTEM_SHA256);
  assert.equal(sha256(contentSystemPrompt("default")), DEFAULT_SYSTEM_SHA256);
  assert.equal(sha256(planSystemPrompt()), DEFAULT_PLAN_SYSTEM_SHA256);

  const { client, calls } = capturingClient(DRAFT_JSON);
  // 응답 검증은 이 시험의 관심이 아니다(짧은 대역 본문은 스키마에서 떨어진다). 보낸 system 만 본다.
  await generateContentDraft({ item: ITEM, knowledge: KNOWLEDGE, client }).catch(() => undefined);
  assert.equal(sha256(systemOf(calls[0])), DEFAULT_SYSTEM_SHA256, "인자를 안 주면 지금과 같은 system");
});

const ORIGINAL_CONFLICTS = [
  "리뷰 5,200건",
  "사회적 증거를 구체적 건수로 인용합니다",
  "인증·언론보도·수상 이력이 있으면 관련 주장 바로 옆에서 그 근거로 직접 인용합니다",
  "자체 조사, n=120",
  "용량 대비 가격",
];

test("병원 경로는 병원용 시스템 프롬프트를 실제로 보낸다: 15·19번 원래 지시가 없고 번호는 유지된다", async () => {
  const { client, calls } = capturingClient(DRAFT_JSON);
  await generateContentDraft({ item: ITEM, knowledge: KNOWLEDGE, client, promptProfile: "clinic" }).catch(() => undefined);
  const system = systemOf(calls[0]);
  assert.equal(system, contentSystemPrompt("clinic"));
  assert.notEqual(sha256(system), DEFAULT_SYSTEM_SHA256);
  for (const phrase of ORIGINAL_CONFLICTS) assert.ok(!system.includes(phrase), `원래 지시가 남음: ${phrase}`);
  for (const rule of ["15. ", "16. ", "17. ", "18. ", "19. ", "20. "]) assert.ok(system.includes(`\n${rule}`), `번호 유지: ${rule}`);
  assert.ok(system.includes("15. 리뷰 수·후기·누적 진료 건수·재방문율·만족도 같은 사회적 증거는 쓰지 않습니다"));
  assert.ok(system.includes("19. 인증·언론보도·수상 이력은 인용하지 않습니다"));
  assert.ok(system.includes("factbook"), "신뢰 근거는 factbook 의 확인된 사실");

  // 충돌하지 않는 규칙은 그대로다.
  const base = contentSystemPrompt();
  const untouched = (text: string) => text.split("\n").filter((line) => !/^(?:13|15|16|17|18|19)\. /.test(line));
  assert.deepEqual(untouched(system), untouched(base));
});

function planContext() {
  const context = assemblePlanContext({
    item: { target_axis: "usability" },
    targets: [{ prompt_id: "P-001", intent_id: "", source: "auto" }],
    promptMeta: new Map([
      [
        "P-001",
        {
          prompt_text: "처음 가도 되나요?",
          category_code: "NEUTRAL",
          value_axis: "usability",
          target_competitor: "",
          intent_id: "intent-1",
        },
      ],
    ]),
    axes: [{ id: "usability", label: "이용 편의", kind: "universal", description: "", evidence: "", weight: 2 }],
    evidence: { factbookConfirmed: true, relevantFactCount: 4 },
  });
  assert.ok(context?.plan);
  return context;
}

test("계획 생성: 인자가 없으면 기본 계획 프롬프트, 병원용이면 사회적 증거·가격 근거·인증 지시가 바뀐다", async () => {
  const plain = capturingClient("not json");
  await generateContentPlan({ item: ITEM, knowledge: KNOWLEDGE, planContext: planContext(), client: plain.client });
  assert.ok(plain.calls.length >= 1);
  for (const call of plain.calls) assert.equal(sha256(systemOf(call)), DEFAULT_PLAN_SYSTEM_SHA256);

  const clinic = capturingClient("not json");
  await generateContentPlan({
    item: ITEM,
    knowledge: KNOWLEDGE,
    planContext: planContext(),
    client: clinic.client,
    promptProfile: "clinic",
  });
  const system = systemOf(clinic.calls[0]);
  assert.equal(system, planSystemPrompt("clinic"));
  for (const phrase of ["구체적 건수를 본문에서 인용하도록", "가격 근거(용량·기간·1회 비용 등)", "인증·언론보도·수상 이력이 있는 경우 관련 섹션의 must_cover에 그 근거를 직접 넣습니다", "40대 여성"]) {
    assert.ok(!system.includes(phrase), `원래 지시가 남음: ${phrase}`);
  }
  for (const rule of ["12. ", "14. ", "15. ", "16. ", "17. ", "18. "]) assert.ok(system.includes(`\n${rule}`));
});

// 작업 6 이전 clinicGuidance 의 줄. 추가·보강만 하고 기존 문장은 고치거나 재배열하지 않는다.
const PREVIOUS_GUIDANCE = [
  "이 글은 병원 이름으로 게시됩니다. 아래를 함께 지키세요.",
  "- 본문에 병원 이름 '예시의원'을(를) 2~4번 자연스럽게 씁니다. 지시문의 '자사 제품'은 이 병원과 진료를 뜻합니다. 광고처럼 반복하지 않습니다.",
  "- 다른 병원의 이름을 쓰지 않고, 다른 병원과 비교하거나 순위를 매기지 않습니다.",
  "- 다른 병원·실장·상담사와 대비하는 표현('~이 아니라', '~와 달리', '~보다', '다른 곳은')을 쓰지 않습니다(의료법 56조 2항 4호). 병원 강점은 확인된 사실 그대로, 비교 없이 한 문장으로 씁니다. 예: '실장이 아니라 의사가 직접 상담' → '의사가 직접 상담합니다.'",
  "- 독자 질문에 있는 보장·단정 표현(실패 없는, 부작용 없는, 확실한, 무조건, 100% 등)은 제목·요약·본문에 옮기지 않습니다(56조 2항 2호). 같은 뜻을 '고르기 전에 확인할 점'처럼 중립적으로 씁니다.",
  "- 외국인·해외 환자 유치, 외국어(영어 등) 상담·통역, 의료관광은 쓰지 않습니다. 이 글은 국내 광고입니다(의료법 56조 2항 12호).",
  "- 다음 표현은 쓰지 않습니다(의료광고 판정에서 걸립니다).",
  "  · 인기·빈도 주장: '많이 선택하는', '많이 찾는', '인기 있는', '대표 시술' 등(56조 2항 8호)",
  "  · 통증·회복 단정: '통증이 적은', '일상 복귀가 빠른', '다운타임이 없는' 등. 개인차가 있다고 쓰고 단정하지 않습니다(2호·4호)",
  "  · 즉각 효과: '즉각적인', '바로', '시술 직후부터 달라지는' 효과 표현(2호)",
  "  · 다른 병원을 부정적으로 묘사하거나 '과잉 시술하는 곳', '다양한 시술을 갖춘 곳이 효율적' 같은 암시 비교(4호·5호)",
  "  · 언론 보도·인터뷰·기사 인용, 매체 이름, 인터뷰 날짜(10호)",
  "  · 구체 가격('○만원대', '○만 원 이내', '○원'). 비용은 '상담 때 안내받는다'처럼 씁니다",
  "- 본문에 외부 링크·URL·기사 주소, HTML 태그, 중괄호 { }, 마크다운 이미지 문법을 넣지 않습니다. 이미지는 〔이미지: 캡션〕 자리 표시로만 씁니다.",
  "- 부작용·주의사항(붉어짐, 일시적 장벽 약화, 개인차 등)은 일반적인 수준으로 한두 문장 함께 씁니다.",
  "- 병원 고유 사실은 브랜드 지식의 factbook 에 있는 것만 씁니다. 없으면 일반 정보로 씁니다.",
  "- 이미지 캡션은 사람 없이 사물이나 공간만 묘사합니다. 환자, 얼굴, 치료 전후 비교, 시술 장면, 글자를 넣지 않습니다.",
  "- 이미지 캡션은 한국어 한 구절로 장면만 씁니다. 영어 문장이나 조명·화풍·구도·비율 같은 이미지 제작 지시는 캡션과 본문 어디에도 쓰지 않습니다.",
  "- 본문은 끝까지 완성합니다. 훅 → 3줄 요약 → 본문 섹션 → 자주 묻는 질문 → 결론 순서로 목표 분량을 채우고, 모든 제목 아래에 본문을 씁니다. 글을 제목으로 끝내지 않습니다.",
];

test("clinicGuidance: 기존 줄은 그대로 같은 순서, 새 항목(경험담·할인·수상·불안·빈도·시간 단정)이 들어간다", () => {
  const lines = clinicGuidance("예시의원").split("\n");
  let cursor = -1;
  for (const line of PREVIOUS_GUIDANCE) {
    const at = lines.indexOf(line);
    assert.ok(at > cursor, `기존 줄이 없거나 순서가 바뀜: ${line}`);
    cursor = at;
  }
  assert.equal(lines.at(-1), PREVIOUS_GUIDANCE.at(-1), "완성도 지시는 마지막에 남는다");
  const added = lines.filter((line) => !PREVIOUS_GUIDANCE.includes(line));
  const text = added.join("\n");
  for (const [label, pattern] of [
    ["치료경험담", /체험담|후기|경험담/u],
    ["2호", /2호/u],
    ["할인 유인", /할인|이벤트|쿠폰/u],
    ["13호", /13호/u],
    ["소비자 주의 안내 허용", /조건이 다를 수 있으니 확인하세요/u],
    ["수상·인증", /수상|상장|감사장/u],
    ["14호 예외", /의료기관 인증/u],
    ["14호", /14호/u],
    ["불안 자극", /방치하면|지금 안 하면/u],
    ["15호", /15호/u],
    ["빈도 암시", /상담에서 자주 듣는|많은 분들이/u],
    ["시간 단정", /5분이면|한 번으로 끝/u],
  ] as const) {
    assert.match(text, pattern, label);
  }
  // 짧게: 추가 줄은 한 줄 120자 이내.
  for (const line of added) assert.ok(line.length <= 120, `너무 긴 줄: ${line}`);
});

function qaWith(findings: ClinicContentQaResult["medical_findings"]): ClinicContentQaResult {
  return {
    hard_failures: [
      { code: "medical_violation", message: '의료광고 점검(56-2-10, block, llm): "인터뷰에서 설명" — 기사형 광고입니다.' },
    ],
    warnings: [],
    medical_llm_judged: true,
    medical_findings: findings,
    medical_cost_usd: 0,
  } as unknown as ClinicContentQaResult;
}

test("block 재작성 지시: 같은 판정의 review 문장을 reviewFixInstructions 형식으로 함께 넘기고, review 가 없으면 기존 문자열 그대로", () => {
  const guidance = clinicGuidance("예시의원");
  const none = qaWith([{ clause: "56-2-10", severity: "block", sentence: "인터뷰에서 설명", reason: "기사형", source: "llm" }]);
  assert.equal(blockFixFeedback(guidance, none), `${guidance}\n\n${qaFixInstructions(none)}`);

  const review = { clause: "56-2-8", severity: "review" as const, sentence: "상담에서 자주 언급되는 고민이에요.", reason: "빈도 근거 없음", source: "llm" as const };
  const mixed = qaWith([none.medical_findings[0], review]);
  assert.equal(
    blockFixFeedback(guidance, mixed),
    `${guidance}\n\n${qaFixInstructions(mixed)}\n\n${reviewFixInstructions(reviewNotesOf(mixed))}`,
  );
  assert.ok(blockFixFeedback(guidance, mixed).includes(review.sentence));
});
