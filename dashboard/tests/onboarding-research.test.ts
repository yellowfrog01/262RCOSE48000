import assert from "node:assert/strict";
import test from "node:test";
import {
  ResearchPayloadSchema,
  researchForForm,
  type OnboardingView,
} from "../lib/onboarding/contracts";

const BASE = {
  business_type: "hyperlocal",
  business_type_reason: "",
  items: [],
  differentiator_candidates: [],
  notes: "",
};

test("조사 결과의 경쟁 병원 후보(competitors)는 선택 필드다", () => {
  // 옛 행(필드 없음)도 통과하고 기본값은 빈 배열.
  assert.deepEqual(ResearchPayloadSchema.parse(BASE).competitors, []);
  const parsed = ResearchPayloadSchema.parse({
    ...BASE,
    competitors: [{ name: "경쟁의원", url: "https://rival.example" }, { name: "이름만" }],
  });
  assert.deepEqual(parsed.competitors, [
    { name: "경쟁의원", url: "https://rival.example" },
    { name: "이름만", url: "" },
  ]);
});

test("competitors 는 길이·필드를 제한한다 (strict)", () => {
  assert.equal(
    ResearchPayloadSchema.safeParse({
      ...BASE,
      competitors: Array.from({ length: 11 }, (_, i) => ({ name: `c${i}` })),
    }).success,
    false,
  );
  assert.equal(
    ResearchPayloadSchema.safeParse({ ...BASE, competitors: [{ name: "a", extra: 1 }] }).success,
    false,
  );
  assert.equal(
    ResearchPayloadSchema.safeParse({ ...BASE, competitors: [{ name: "" }] }).success,
    false,
  );
});

function view(partial: Partial<OnboardingView>): Pick<OnboardingView, "research" | "research_error" | "status"> {
  return { research: null, research_error: null, status: "awaiting_customer", ...partial };
}

test("자동 조사 실패로 빈 조사가 된 awaiting_customer 는 질문만 있는 화면을 연다", () => {
  const research = researchForForm(view({ research_error: "자동 조사 실패: boom" }));
  assert.ok(research);
  assert.deepEqual(research.items, []);
  assert.deepEqual(research.differentiator_candidates, []);
  assert.deepEqual(research.competitors, []);
});

test("아직 조사 중이면(오류 없음) 화면은 준비 중 안내를 유지한다", () => {
  assert.equal(researchForForm(view({ status: "researching" })), null);
  assert.equal(researchForForm(view({})), null);
  assert.equal(
    researchForForm(view({ status: "researching", research_error: "자동 조사 실패: x" })),
    null,
  );
});

test("정상 조사 결과는 그대로 쓴다", () => {
  const research = ResearchPayloadSchema.parse(BASE);
  assert.equal(researchForForm(view({ research })), research);
});
