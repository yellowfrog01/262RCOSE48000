import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnswerSpotlight } from "../components/overview/AnswerSpotlight";
import { CitationDigest } from "../components/overview/CitationDigest";
import type { ByPrompt } from "../types";

// The standalone tsx runner transpiles imported TSX with the classic runtime.
(globalThis as typeof globalThis & { React: typeof React }).React = React;
const { createElement } = React;

test("overview citation digest keeps a minimum height without clipping its rows", () => {
  const html = renderToStaticMarkup(
    createElement(CitationDigest, {
      brand: "breezm",
      brandName: "브리즘",
      buckets: [],
      domains: [],
    }),
  );

  assert.match(html, /lg:min-h-\[390px\]/);
  assert.doesNotMatch(html, /lg:h-\[390px\]/);
});

test("overview answer spotlight avoids attaching a fixed Korean particle to brand names", () => {
  const rows = [
    {
      prompt_id: "NEUTRAL-001",
      category_code: "NEUTRAL",
      category: "중립 탐색",
      prompt_text: "얼굴형에 맞는 안경 추천",
      sample_response_preview: "브리즘을 포함한 여러 선택지를 비교합니다.",
      subcategory: "맞춤 안경",
      target_competitor: "",
      runs: 2,
      mention_count: 1,
      mention_rate: 50,
      recommendation_count: 1,
      recommendation_rate: 50,
      top1_count: 0,
      top1_rate: 0,
      top3_count: 1,
      top3_rate: 50,
      positive_count: 1,
      neutral_count: 1,
      negative_count: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      surfaced_count: 0,
      co_mentioned_count: 0,
      not_surfaced_count: 0,
    } as ByPrompt,
  ];
  const html = renderToStaticMarkup(
    createElement(AnswerSpotlight, {
      brand: "breezm",
      brandName: "브리즘",
      rows,
      model: "AI 검색",
    }),
  );

  assert.match(html, /브리즘 언급 AI 검색 답변 상세보기/);
  assert.doesNotMatch(html, /브리즘가 언급/);
});
