import assert from "node:assert/strict";
import test from "node:test";
import {
  checkTossStructure,
  extractForbiddenTerms,
  extractNumberClaims,
  qaFixInstructions,
  runContentQa,
  runFullContentQa,
  splitContentUnits,
  type ContentQaInput,
} from "../lib/content/qa";
import type { ProductPolicy } from "../lib/content/planning";

const NEUTRAL_POLICY: ProductPolicy = {
  targetPercent: 10,
  recommendedMinPercent: 0,
  maxPercent: 15,
  firstMention: "after_neutral_answer",
  ctaTarget: 0,
  ctaMax: 1,
  measurement: "",
};

function input(overrides: Partial<ContentQaInput> = {}): ContentQaInput {
  return {
    markdown: "## 기준\n\n일반적인 선택 기준을 설명합니다.",
    brandTerms: ["예시병원"],
    restrictions: [],
    policy: NEUTRAL_POLICY,
    questionTexts: [],
    allowedExternalUrls: [],
    ...overrides,
  };
}

test("restrictions 인용구가 금지 용어로 추출된다", () => {
  assert.deepEqual(
    extractForbiddenTerms([
      "'치료', '완치' 등 의료 효능 단정 표현 금지 (비의료기기)",
      "“요실금 치료기” 명칭 사용 금지",
      "과장 없는 설명형 톤 유지", // 인용구 없음 — 추출 대상 아님
    ]),
    ["치료", "완치", "요실금 치료기"],
  );
});

test("본문·제목의 금지 표현은 하드게이트다", () => {
  const result = runContentQa(
    input({
      markdown: "## 효과\n\n이 기기는 요실금을 완치할 수 있습니다.",
      restrictions: ["'완치' 표현 금지"],
    }),
  );
  assert.equal(result.hard_failures.length, 1);
  assert.equal(result.hard_failures[0].code, "forbidden_expression");

  const viaTitle = runContentQa(
    input({
      restrictions: ["'완치' 표현 금지"],
      auxiliaryText: "완치를 약속하는 제목",
    }),
  );
  assert.equal(viaTitle.hard_failures[0]?.code, "forbidden_expression");

  const fix = qaFixInstructions(result);
  assert.match(fix, /완치/);
  assert.match(fix, /지적된 항목만 고치고/);
});

test("content unit 분해는 문단·리스트·표 행을 세고 헤딩은 제외한다", () => {
  const units = splitContentUnits(
    [
      "## 소제목",
      "",
      "첫 문단입니다.",
      "",
      "- 항목 하나",
      "- 항목 둘",
      "",
      "| 기준 | 값 |",
      "| --- | --- |",
      "| 소음 | 낮음 |",
    ].join("\n"),
  );
  assert.equal(units.length, 5); // 문단1 + 리스트2 + 표(헤더행+데이터행)2
  assert.ok(units.every((unit) => !unit.text.includes("#")));
});

test("자사 중심 비중이 상한을 넘으면 하드게이트, 실측치가 기록된다", () => {
  const markdown = [
    "## 안내",
    "",
    "예시병원는 저주파 방식의 기기입니다. 설정이 쉽고 강도 조절이 됩니다.",
    "",
    "일반 팁.",
  ].join("\n");
  const result = runContentQa(input({ markdown }));
  assert.ok(result.measured.product_share_percent !== null);
  assert.ok(result.measured.product_share_percent > 15);
  assert.equal(result.hard_failures[0]?.code, "product_share_exceeded");
});

test("maxPercent 0 정책에서는 자사 언급과 CTA 모두 금지된다", () => {
  const result = runContentQa(
    input({
      markdown:
        "## 안내\n\n예시병원 제품 이야기.\n\n[공식몰](https://brand.example/shop)",
      policy: { ...NEUTRAL_POLICY, maxPercent: 0, ctaMax: 0 },
      allowedExternalUrls: ["https://brand.example"],
    }),
  );
  const codes = result.hard_failures.map((issue) => issue.code).sort();
  assert.deepEqual(codes, ["cta_limit_exceeded", "product_mention_forbidden"]);
});

test("CTA(승인 도메인 링크) 수가 상한을 넘으면 하드게이트다", () => {
  const markdown = [
    "## 안내",
    "",
    "기준 설명.",
    "",
    "[구매](https://brand.example/a) 그리고 [상담](https://brand.example/b)",
  ].join("\n");
  const result = runContentQa(
    input({
      markdown,
      allowedExternalUrls: ["https://brand.example"],
    }),
  );
  assert.equal(result.measured.cta_count, 2);
  assert.equal(result.hard_failures[0]?.code, "cta_limit_exceeded");
});

test("질문 커버리지 미달은 하드게이트가 아니라 경고다", () => {
  const result = runContentQa(
    input({
      markdown: "## 세척 방법\n\n기기는 물세척이 가능합니다.",
      questionTexts: [
        "기기 세척 방법이 궁금해요", // 커버됨
        "배송 기간과 반품 절차는 어떻게 되나요", // 미커버
      ],
    }),
  );
  assert.equal(result.hard_failures.length, 0);
  assert.equal(result.measured.covered_questions, 1);
  assert.equal(result.measured.total_questions, 2);
  assert.equal(result.warnings[0]?.code, "question_not_covered");
});

test("수치 주장 추출은 단위 있는 수치만 잡고 연도는 무시한다", () => {
  assert.deepEqual(
    extractNumberClaims(
      "2024년 오프라인 대비 평균 21.1% 저렴하고 KCSI 26년 연속 1위, 긴급출동 연 최대 6회 지원. 보험료는 20만원대.",
    ),
    ["21.1%", "26년 연속", "1위", "6회", "20만원"],
  );
  assert.deepEqual(extractNumberClaims("2023년에 설립된 회사"), []);
});

test("브랜드 인접 unit의 미근거 수치는 경고, 근거 있으면 통과, 일반 지식 수치는 무시", () => {
  const markdown = [
    "## 안내",
    "",
    "예시병원는 강도 10단계 조절이 되고 오프라인 대비 평균 21.1% 저렴합니다.",
    "",
    "일반적으로 대물 한도는 1억원 이상으로 설정하는 것이 안전합니다.",
  ].join("\n");
  // policy: null — 이 테스트의 관심사는 수치 검증뿐, 비중 게이트는 끈다.
  const result = runContentQa(
    input({
      markdown,
      policy: null,
      factReferenceText: "제품 스펙: 강도 10단계 조절",
    }),
  );
  // 10단계는 근거 텍스트에 있음("단계"는 패턴 밖) / 21.1%는 미근거 / 1억원은 브랜드 unit 아님
  assert.deepEqual(
    result.unverified_numbers.map((entry) => entry.claim),
    ["21.1%"],
  );
  assert.ok(
    result.warnings.some((warning) => warning.code === "unverified_brand_number"),
  );
  assert.equal(result.hard_failures.length, 0); // 경고일 뿐 게이트가 아니다

  const verified = runContentQa(
    input({
      markdown,
      policy: null,
      factReferenceText: "공식 안내: 오프라인 대비 평균 21.1% 저렴, 강도 10단계",
    }),
  );
  assert.deepEqual(verified.unverified_numbers, []);

  // 참조 텍스트가 없으면 수치 검사를 건너뛴다 (지식 미구성 브랜드 소음 방지)
  const noReference = runContentQa(input({ markdown, policy: null }));
  assert.deepEqual(noReference.unverified_numbers, []);
});

test("권위 인용 표현에 기관명+연도 출처가 없으면 하드게이트다", () => {
  const result = runContentQa(
    input({
      markdown: "## 안내\n\n최근 조사 결과 이용자 만족도가 크게 높아졌습니다.",
      policy: null,
    }),
  );
  assert.ok(
    result.hard_failures.some((issue) => issue.code === "source_citation_missing"),
  );
});

test("권위 인용 표현에 기관명+연도 출처가 있으면 통과한다", () => {
  const result = runContentQa(
    input({
      markdown:
        "## 안내\n\n최근 조사 결과 이용자 만족도가 크게 높아졌습니다(출처: 한국소비자원, 2026).",
      policy: null,
    }),
  );
  assert.ok(
    !result.hard_failures.some((issue) => issue.code === "source_citation_missing"),
  );
});

test("제목·요약(auxiliaryText)의 브랜드 수치도 검사된다", () => {
  const result = runContentQa(
    input({
      markdown: "## 안내\n\n일반 설명입니다.",
      auxiliaryText: "예시병원, KCSI 26년 연속 1위의 선택",
      factReferenceText: "브랜드 지식 없음",
    }),
  );
  assert.deepEqual(
    result.unverified_numbers.map((entry) => entry.claim).sort(),
    ["1위", "26년 연속"],
  );
});

const TOSS_COMPLETE_BODY = [
  "케겔 기기를 처음 쓸 때 강도를 어떻게 잡아야 할지 막막할 때가 있어요.",
  "",
  "## 📌 케겔 기기 3줄 요약",
  "",
  "1. 처음에는 기본 강도로 시작하면 됩니다.",
  "2. 안전 조건 세 가지를 먼저 확인하세요.",
  "3. 사용 전 피해야 하는 경우도 함께 알아두세요.",
  "",
  "## 🧐 바로 시작해도 되나요?",
  "",
  "네, 기본 강도에서 시작하면 됩니다.",
  "",
  "〔이미지: 강도 단계별 설정 화면을 보여주는 스크린샷〕",
  "",
  "## 🙋 이런 분들께 추천해요",
  "",
  "골반저근 운동이 처음인 분들께 특히 좋습니다.",
  "",
  "〔이미지: 운동 매트 위에서 스트레칭하는 여성의 모습〕",
  "",
  "## 🛁 세척과 보관은 어떻게 하나요?",
  "",
  "사용 후 물로 헹구고 완전히 말린 뒤 보관하면 됩니다.",
  "",
  "## 💬 케겔 기기, 자주 묻는 질문도 살펴보아요",
  "",
  "1️⃣ 처음부터 높은 강도로 써도 되나요?",
  "✅ 아니요, 기본 강도부터 시작하는 것을 권장합니다.",
  "",
  "케겔 기기는 기본 강도로 시작해 몸 상태를 확인하며 단계를 올리는 것이 안전합니다. 사용 전 안내를 먼저 확인해 보세요.",
].join("\n");

test("checkTossStructure: 훅·3줄 요약·FAQ·이미지 자리가 모두 있으면 하드게이트가 없다", () => {
  const result = checkTossStructure(TOSS_COMPLETE_BODY, "short");
  assert.deepEqual(result.hard, []);
});

test("checkTossStructure: 이미지 자리가 분량 기준보다 적으면 image_count_below_target", () => {
  const result = checkTossStructure(TOSS_COMPLETE_BODY, "long");
  assert.ok(
    result.hard.some((issue) => issue.code === "image_count_below_target"),
  );
});

test("checkTossStructure: 훅 없이 헤딩으로 시작하면 hook_missing", () => {
  const result = checkTossStructure("## 📌 3줄 요약\n\n1. 하나\n2. 둘\n3. 셋");
  assert.ok(result.hard.some((issue) => issue.code === "hook_missing"));
});

test("checkTossStructure: 3줄 요약 섹션이 없으면 summary_section_missing", () => {
  const result = checkTossStructure(
    TOSS_COMPLETE_BODY.replace("📌 케겔 기기 3줄 요약", "📌 핵심 정리"),
  );
  assert.ok(
    result.hard.some((issue) => issue.code === "summary_section_missing"),
  );
});

test("checkTossStructure: FAQ 섹션이 없으면 faq_section_missing", () => {
  const result = checkTossStructure(
    TOSS_COMPLETE_BODY.replace(
      "## 💬 케겔 기기, 자주 묻는 질문도 살펴보아요",
      "## 💬 마무리",
    ),
  );
  assert.ok(result.hard.some((issue) => issue.code === "faq_section_missing"));
});

test("checkTossStructure: 본문 H2가 3개 미만이면 content_depth_insufficient", () => {
  const result = checkTossStructure(
    "훅 문단입니다.\n\n## 📌 3줄 요약\n\n1. 하나\n2. 둘\n3. 셋\n\n## 🧐 궁금해요\n\n내용입니다.\n\n〔이미지: 장면〕\n\n## 자주 묻는 질문\n\n1️⃣ 질문\n✅ 답변",
  );
  assert.ok(
    result.hard.some((issue) => issue.code === "content_depth_insufficient"),
  );
});

test("checkTossStructure: 이미지 자리 표시가 없으면 image_slot_missing", () => {
  const result = checkTossStructure(
    TOSS_COMPLETE_BODY.replace(
      "〔이미지: 강도 단계별 설정 화면을 보여주는 스크린샷〕\n\n",
      "",
    ).replace("〔이미지: 운동 매트 위에서 스트레칭하는 여성의 모습〕\n\n", ""),
  );
  assert.ok(result.hard.some((issue) => issue.code === "image_slot_missing"));
});

test("runFullContentQa: 정책 QA와 토스 구조 QA가 합쳐진다", () => {
  const result = runFullContentQa(
    input({
      markdown: "## 효과\n\n이 기기는 요실금을 완치할 수 있습니다.",
      restrictions: ["'완치' 표현 금지"],
    }),
  );
  const codes = result.hard_failures.map((issue) => issue.code).sort();
  assert.deepEqual(codes, [
    "content_depth_insufficient",
    "faq_section_missing",
    "forbidden_expression",
    "hook_missing",
    "image_slot_missing",
    "summary_section_missing",
  ]);
});

test("깨끗한 본문은 게이트를 통과한다", () => {
  const result = runContentQa(
    input({
      markdown:
        "## 선택 기준\n\n일반 기준을 먼저 봅니다. 강도 조절 범위, 소음 수준, 세척과 보관 난이도, 그리고 하루에 낼 수 있는 시간까지 네 가지를 차례로 살펴보면 실패 확률이 크게 줄어듭니다.\n\n예시병원를 예로 들면 강도 조절이 됩니다.\n\n추가로 소음, 관리 난이도, 사용 주기의 세 가지 기준을 상세히 비교해 보고, 생활 패턴에 맞는지 확인한 뒤 결정하는 것이 좋습니다. 특히 처음 몇 주는 낮은 강도로 몸의 반응을 확인하는 기간으로 두는 편이 안전합니다.",
      restrictions: ["'완치' 금지"],
    }),
  );
  assert.equal(result.hard_failures.length, 0);
});

test("수치 주장은 줄을 넘지 않고, 위염·위내시경의 '위'는 순위로 보지 않는다", () => {
  assert.deepEqual(extractNumberClaims("확인할 것 2\n위염 증상 요약"), []);
  assert.deepEqual(extractNumberClaims("1 위내시경 안내"), []);
  assert.deepEqual(extractNumberClaims("지역 3위 병원"), ["3위"]);
});
