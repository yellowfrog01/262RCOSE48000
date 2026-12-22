import assert from "node:assert/strict";
import test from "node:test";
import { appendClosingBlock, buildClosingBlock } from "../lib/content/closing-block";

const FIXED_DATE = new Date("2026-08-10T00:00:00.000Z");

test("buildClosingBlock: 공식 URL과 정책 허용 시 CTA 카드가 붙는다", () => {
  const block = buildClosingBlock({
    brandName: "예시병원",
    officialUrl: "https://exampleclinic.example",
    productPolicy: { maxPercent: 15 } as never,
    relatedItems: [],
    generatedAt: FIXED_DATE,
  });
  assert.match(block, /## 더 알아보기/);
  assert.match(block, /\[예시병원 공식 사이트 바로가기\]\(https:\/\/exampleclinic\.example\)/);
});

test("buildClosingBlock: maxPercent=0 정책이면 브랜드 링크 없이 중립 문구만 나온다", () => {
  const block = buildClosingBlock({
    brandName: "예시병원",
    officialUrl: "https://exampleclinic.example",
    productPolicy: { maxPercent: 0 } as never,
    relatedItems: [],
    generatedAt: FIXED_DATE,
  });
  assert.doesNotMatch(block, /exampleclinic\.example/);
  assert.match(block, /전문가와 상담해 보는 것을 권장해요/);
});

test("buildClosingBlock: 공식 URL이 없으면 정책과 무관하게 링크를 넣지 않는다", () => {
  const block = buildClosingBlock({
    brandName: "예시병원",
    officialUrl: null,
    productPolicy: null,
    relatedItems: [],
    generatedAt: FIXED_DATE,
  });
  assert.doesNotMatch(block, /\[예시병원 공식 사이트/);
});

test("buildClosingBlock: 관련 글이 있으면 내부 링크 목록을 만든다", () => {
  const block = buildClosingBlock({
    brandName: "예시병원",
    officialUrl: null,
    productPolicy: null,
    relatedItems: [
      { title: "케겔 기기 비교 가이드", slug: "kegel-compare" },
      { title: "소재·품질 검증 가이드", slug: "material-check" },
    ],
    generatedAt: FIXED_DATE,
  });
  assert.match(block, /## 함께 보면 좋은 글/);
  assert.match(block, /- \[케겔 기기 비교 가이드]\(\/kegel-compare\)/);
  assert.match(block, /- \[소재·품질 검증 가이드]\(\/material-check\)/);
});

test("buildClosingBlock: 관련 글이 없으면 그 섹션 자체를 만들지 않는다", () => {
  const block = buildClosingBlock({
    brandName: "예시병원",
    officialUrl: null,
    productPolicy: null,
    relatedItems: [],
    generatedAt: FIXED_DATE,
  });
  assert.doesNotMatch(block, /함께 보면 좋은 글/);
});

test("buildClosingBlock: 작성 기준일과 면책 문구가 항상 들어간다", () => {
  const block = buildClosingBlock({
    brandName: "예시병원",
    officialUrl: null,
    productPolicy: null,
    relatedItems: [],
    generatedAt: FIXED_DATE,
  });
  assert.match(block, /작성 기준: 2026년 8월 10일/);
  assert.match(block, /정보 제공을 목적으로 작성되었으며/);
});

test("appendClosingBlock: 본문 끝의 공백을 정리하고 블록을 붙인다", () => {
  const result = appendClosingBlock("본문 내용\n\n\n", "## 더 알아보기\n\n내용");
  assert.equal(result, "본문 내용\n## 더 알아보기\n\n내용\n");
});
