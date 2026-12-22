import assert from "node:assert/strict";
import test from "node:test";
import {
  bodyCharCount,
  emptyHeadings,
  precheckDraft,
  styleTextLeaks,
} from "../lib/clinic/content-precheck";

const draft = (body: string) => ({ title: "t", summary: "s", body_markdown: body });

test("empty headings: a trailing heading and a heading followed only by an image are empty", () => {
  assert.deepEqual(emptyHeadings("도입\n\n## 첫째\n\n내용\n\n## 둘째\n\n〔이미지: 컵〕\n\n## 셋째"), ["둘째", "셋째"]);
  assert.deepEqual(emptyHeadings("## 상위\n\n### 하위\n\n내용"), [], "하위 제목 아래 내용이 있으면 상위도 찬 것");
});

test("short draft ending on an empty heading asks for a full rewrite", () => {
  const body = "〔이미지: 청진기〕\n\n도입 문단이에요.\n\n## 감기 3줄 요약\n\n1. 하나\n\n## 질문의 조건과 검색 의도 정리";
  const result = precheckDraft({ draft: draft(body), length: "medium", stopReason: "end_turn" });
  assert.equal(result.rewrite, true);
  const codes = result.issues.map((issue) => issue.code);
  assert.ok(codes.includes("body_too_short"));
  assert.ok(codes.includes("empty_section"));
  assert.ok(codes.includes("structure_incomplete"));
  assert.equal(result.bodyChars, bodyCharCount(body));
});

test("max_tokens stop is reported as truncation", () => {
  const result = precheckDraft({ draft: draft("짧음"), length: "short", stopReason: "max_tokens" });
  assert.equal(result.issues[0].code, "draft_truncated");
  assert.equal(result.rewrite, true);
});

test("english image style text in the body is flagged, a clinic english name is not", () => {
  const leaked = "〔이미지: 진료실〕\n\nnatural, candid photograph, soft natural lighting, shallow depth of field\n\n본문";
  assert.equal(styleTextLeaks(leaked).length, 1);
  assert.equal(styleTextLeaks("〔이미지: 3D soft-render illustration of a cup, pastel gradient〕").length, 1);
  assert.deepEqual(styleTextLeaks("Dr.Haneul Clinic 에서 상담해요.\n〔이미지: 창가의 물컵〕"), []);
});

test("fewer image slots than the target is a warning, not a rewrite (pilot 2026-11-08)", () => {
  const detail = "피부 상태와 생활 습관을 함께 보고 시술 간격을 정해요. ".repeat(20);
  const body = [
    "〔이미지: 상담실 책상 위 피부 측정 기기〕",
    "도입 문단이에요.",
    "## 리프팅 3줄 요약\n\n1. 하나\n\n2. 둘\n\n3. 셋",
    `## 첫째\n\n${detail}`,
    "〔이미지: 창가의 화분〕",
    `## 둘째\n\n${detail}`,
    "〔이미지: 정돈된 대기실〕",
    `## 셋째\n\n${detail}`,
    `## 리프팅, 자주 묻는 질문\n\nQ1. 언제?\n\nA. 상담 뒤 정해요.\n\n${detail}`,
    "마무리 문단이에요.",
  ].join("\n\n");
  const result = precheckDraft({ draft: draft(body), length: "medium", stopReason: "end_turn" });
  assert.deepEqual(result.issues, []);
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].message.includes("이미지 자리가 3곳뿐입니다"));
});
