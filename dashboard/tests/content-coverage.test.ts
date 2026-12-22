import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBodyCoverage } from "../lib/content/coverage";

const BODY = [
  "# 케겔 운동, 기기 없이 시작해도 될까?",
  "",
  "초기에는 자가 운동부터 시작하는 것이 정석입니다.",
  "",
  "## 기기 없이 하는 케겔 운동 방법",
  "",
  "호흡과 함께 5초 수축을 반복합니다.",
  "",
  "## 언제 기기의 도움을 받을까",
  "",
  "4주 이상 변화가 없으면 EMS 보조기기를 고려합니다.",
  "",
  "### 제품 인증 확인",
  "",
  "식약처 인증 여부를 확인하세요.",
].join("\n");

test("body coverage marks a question covered when its core tokens appear", () => {
  const result = analyzeBodyCoverage(BODY, [
    "케겔 운동 기기 없이 하는 방법 알려줘",
  ]);
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0].covered, true);
});

test("body coverage marks unrelated questions as not covered", () => {
  const result = analyzeBodyCoverage(BODY, [
    "임산부 철분제 복용 시기 언제부터인가요",
  ]);
  assert.equal(result.questions[0].covered, false);
});

test("headings are attributed to the best matching question or marked extra", () => {
  const result = analyzeBodyCoverage(BODY, [
    "케겔 운동 기기 없이 하는 방법 알려줘",
    "케겔 운동기 인증 어떤 걸 확인해야 하나요",
  ]);
  assert.deepEqual(
    result.headings.map((heading) => heading.questionIndex),
    // "기기 없이 하는 케겔 운동 방법" → 질문1, "언제 기기의 도움을 받을까" → 질문1(기기),
    // "제품 인증 확인" → 질문2
    [1, 1, 2],
  );
});

test("empty body yields no headings and uncovered questions", () => {
  const result = analyzeBodyCoverage("", ["아무 질문"]);
  assert.equal(result.headings.length, 0);
  assert.equal(result.questions[0].covered, false);
});
