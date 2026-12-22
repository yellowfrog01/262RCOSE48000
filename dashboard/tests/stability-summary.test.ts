import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StabilitySummary } from "../components/core/StabilitySummary";
import { StabilityDigestSchema } from "../types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("engine agreement labels the engine union without implying every prompt used every engine", () => {
  const digest = StabilityDigestSchema.parse({
    prompt_group_count: 4,
    repeat_group_count: 4,
    measured_group_count: 2,
    engine_agreement: {
      status: "partial_coverage",
      agreement: 0.75,
      candidate_prompt_count: 4,
      comparable_prompt_count: 2,
      comparable_prompt_run_groups: 3,
      candidate_engine_count: 3,
      engine_count: 3,
    },
  });

  const html = renderToStaticMarkup(React.createElement(StabilitySummary, { digest }));

  assert.match(html, /비교 포함 엔진 3개/);
  assert.match(html, /질문별 2개 이상/);
  assert.match(html, /질문 2\/4개/);
  assert.match(html, /3개 비교 가능 실행/);
  assert.doesNotMatch(html, /공통 실행/);
});

test("unmeasurable engine agreement describes comparable execution without all-engine wording", () => {
  const digest = StabilityDigestSchema.parse({
    engine_agreement: {
      status: "common_calls_unmeasurable",
      candidate_prompt_count: 4,
      candidate_engine_count: 3,
    },
  });

  const html = renderToStaticMarkup(React.createElement(StabilitySummary, { digest }));

  assert.match(html, /비교 가능한 실행은 있으나/);
  assert.doesNotMatch(html, /공통 실행/);
});

test("two repeats remain a reference pair instead of receiving a formal stability grade", () => {
  const digest = StabilityDigestSchema.parse({
    prompt_group_count: 4,
    repeat_group_count: 4,
    measured_group_count: 0,
    repeated_unmeasurable_group_count: 4,
  });

  const html = renderToStaticMarkup(React.createElement(StabilitySummary, { digest }));

  assert.match(html, /판정 보류/);
  assert.match(html, /유효 응답이 3회 이상/);
  assert.match(html, /2회 반복은 쌍 비교 참고치/);
  assert.doesNotMatch(html, /안정적<\/dt>/);
});
