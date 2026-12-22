import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  DIAGNOSIS_FAQ,
  DIAGNOSIS_QUESTION,
  FEW_SAMPLES_LABEL,
  LATEST_RUN_NOTICE,
  HELP_TEXT,
  NO_AD_RANK_NOTICE,
  COMPARE_LABEL,
  mentionMeaning,
  rateParts,
  reputationBasis,
} from "../lib/clinic/diagnosis-copy";
import { wilsonCI95 } from "../lib/stats";

const JARGON = /NEUTRAL|H2H|API|citation|인용|Wilson|신뢰구간|프롬프트/;

test("customer copy has no jargon", () => {
  const all = [
    ...DIAGNOSIS_FAQ.flatMap((f) => [f.q, f.a]),
    ...Object.values(HELP_TEXT),
    ...Object.values(COMPARE_LABEL),
    NO_AD_RANK_NOTICE,
  ].join("\n");
  assert.doesNotMatch(all, JARGON);
});

test("faq has about six items and covers the not-the-same-as-asking-directly point", () => {
  assert.equal(DIAGNOSIS_FAQ.length, 6);
  assert.ok(DIAGNOSIS_FAQ.some((f) => f.a.includes("직접 물어본 결과와 다를 수 있습니다")));
});

test("a percentage is never shown without its sample size", () => {
  assert.deepEqual(rateParts(wilsonCI95(3, 8)), { percent: "37.5%", count: "8번 중 3번" });
  assert.equal(rateParts(wilsonCI95(0, 0)), null);
  assert.match(mentionMeaning(30), /30개 질문을/);
  // 비율을 그리는 곳은 표본 수도 함께 그린다.
  const block = readFileSync(new URL("../components/clinic/RateBlock.tsx", import.meta.url), "utf8");
  assert.match(block, /parts\.percent/);
  assert.match(block, /parts\.count/);
  const diagnosis = readFileSync(new URL("../components/clinic/ClinicDiagnosis.tsx", import.meta.url), "utf8");
  assert.match(diagnosis, /parts\.percent/);
  assert.match(diagnosis, /parts\.count/);
});

test("reputation basis names its denominator and the no-mention case", () => {
  assert.match(reputationBasis(12, 10, 3), /12번 물어 병원을 언급한 답변 10번/);
  assert.match(reputationBasis(12, 10, 3), /3번은 AI가 병원 정보가 부족/);
  assert.doesNotMatch(reputationBasis(12, 10, 0), /부족/);
  assert.match(reputationBasis(12, 0, 0), /언급한 경우가 없었습니다/);
  assert.doesNotMatch(reputationBasis(12, 10, 3), JARGON);
});

test("diagnosis questions avoid jargon and win or loss words; clinic comparisons keep the ad notice", () => {
  const src = readFileSync(new URL("../components/clinic/ClinicDiagnosis.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /승률|패배|무승부|순위/);
  assert.match(src, /metric === "alternative" \|\| metric === "headToHead"/);
  assert.match(src, /comparesClinics \? .*NO_AD_RANK_NOTICE/);
  const questions = Object.values(DIAGNOSIS_QUESTION).flatMap((q) => [q.label, q.meaning]).join("\n");
  assert.doesNotMatch(questions, JARGON);
  assert.doesNotMatch(questions, /이기|승|패|뺏기/);
});

test("comparison words match the agreed set", () => {
  assert.equal(COMPARE_LABEL.no_change, "변화 없음");
  assert.equal(COMPARE_LABEL.up, "늘었음");
  assert.equal(COMPARE_LABEL.down, "줄었음");
  assert.equal(COMPARE_LABEL.first, "첫 측정");
});

test("diagnosis page links to expert view and shows the ad notice; few-samples label is explained in the faq", () => {
  const src = readFileSync(new URL("../components/clinic/ClinicDiagnosis.tsx", import.meta.url), "utf8");
  assert.match(src, /전문가 보기/);
  assert.match(src, /\/prompts/);
  assert.match(src, /NO_AD_RANK_NOTICE/);
  assert.ok(DIAGNOSIS_FAQ.some((f) => f.a.includes(FEW_SAMPLES_LABEL)));
});

test("customer sessions do not get operator internals on the answer reviewer", () => {
  const src = readFileSync(new URL("../components/prompts/ResponseReviewer.tsx", import.meta.url), "utf8");
  assert.match(src, /!readOnly && totalFlags > 0/);
  assert.match(src, /!readOnly && flagsList\.some/);
  assert.match(src, /!readOnly && p\?\.prompt_id/);
});

test("prompt list and detail carry the latest-run notice; hidden batch content stays admin-only", () => {
  for (const f of ["../app/[brand]/prompts/page.tsx", "../app/[brand]/prompts/[promptId]/page.tsx"]) {
    assert.match(readFileSync(new URL(f, import.meta.url), "utf8"), /LatestRunNotice/);
  }
  const detail = readFileSync(new URL("../app/[brand]/prompts/[promptId]/page.tsx", import.meta.url), "utf8");
  assert.match(detail, /isAdmin \|\| !content\.hidden_batch/);
  assert.equal(LATEST_RUN_NOTICE, "이 화면은 가장 최근 1회 측정 결과입니다. 홈의 숫자는 이번 달 측정을 합친 값이라 다를 수 있습니다.");
});

test("home hides todo cards when counts are unavailable; wording fixed", () => {
  const home = readFileSync(new URL("../components/clinic/ClinicHome.tsx", import.meta.url), "utf8");
  assert.match(home, /!todos \? \[\]/);
  assert.doesNotMatch(DIAGNOSIS_FAQ.map((f) => f.a).join(""), /많은 번/);
});
