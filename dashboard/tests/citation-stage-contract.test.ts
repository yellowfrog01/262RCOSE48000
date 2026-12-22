import assert from "node:assert/strict";
import test from "node:test";
import { finalCitationsForRawResponse } from "../lib/citations";
import { RawResponseSchema } from "../types";

function raw(overrides: Record<string, unknown>) {
  return RawResponseSchema.parse({
    prompt_id: "NEUTRAL-001",
    run_number: 1,
    ...overrides,
  });
}

test("new stage-aware records never promote search results to final citations", () => {
  const row = raw({
    observation_contract_version: "m0b-v1",
    citations: [{ url: "https://owned.example/candidate", title: "Legacy merge" }],
    source_observations: [
      {
        url: "https://owned.example/candidate",
        title: "Candidate",
        stage: "search_result",
        observation_status: "observed",
      },
    ],
  });

  assert.deepEqual(finalCitationsForRawResponse(row), []);
});

test("stage-aware final citations are used and legacy rows retain fallback", () => {
  const staged = raw({
    observation_contract_version: "m0b-v1",
    citations: [{ url: "https://wrong.example/search", title: "Search" }],
    source_observations: [
      {
        url: "https://evidence.example/final",
        title: "Final",
        stage: "inline_citation",
        observation_status: "observed",
      },
    ],
  });
  const legacy = raw({
    citations: [{ url: "https://legacy.example/source", title: "Legacy" }],
  });

  assert.deepEqual(finalCitationsForRawResponse(staged), [
    { url: "https://evidence.example/final", title: "Final" },
  ]);
  assert.deepEqual(finalCitationsForRawResponse(legacy), [
    { url: "https://legacy.example/source", title: "Legacy" },
  ]);
});
