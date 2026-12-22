import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCallTrace, loadCallTrace } from "../lib/runs/call-trace";
import { CitationByCallSchema } from "../types";

const FANOUT_HEADER = [
  "call_key",
  "prompt_id",
  "analysis_intent_id",
  "category_code",
  "subcategory",
  "engine",
  "run_number",
  "call_status",
  "fanout_observation_status",
  "retrieval_observation_status",
  "citation_observation_status",
  "raw_query",
  "query_type",
  "observation_status",
  "observed_at",
].join(",");

const CITATION_HEADER = [
  "call_key",
  "prompt_id",
  "analysis_intent_id",
  "category_code",
  "subcategory",
  "engine",
  "run_number",
  "call_status",
  "fanout_observation_status",
  "retrieval_observation_status",
  "citation_observation_status",
  "url",
  "domain",
  "title",
  "source_stage",
  "provider_semantics",
  "observation_status",
  "observed_at",
].join(",");

test("call trace loader keeps SearchAPI original_query out of fanout and joins exact call_key only", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aao-call-trace-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const results = path.join(root, "results");
  const dashboard = path.join(results, "dashboard");
  await mkdir(dashboard, { recursive: true });

  await writeFile(
    path.join(dashboard, "fanout_by_call.csv"),
    [
      FANOUT_HEADER,
      "NEUTRAL-001|searchapi|1,NEUTRAL-001,trust-001,NEUTRAL,TRUST,searchapi,1,success,provider_hidden,provider_hidden,observed,원 질문,original_query,observed,2026-07-12T00:00:00Z",
      "NEUTRAL-001|searchapi|1,NEUTRAL-001,trust-001,NEUTRAL,TRUST,searchapi,1,success,provider_hidden,provider_hidden,observed,,actual_subquery,provider_hidden,2026-07-12T00:00:00Z",
      "NEUTRAL-001|openai|1,NEUTRAL-001,trust-001,NEUTRAL,TRUST,openai,1,success,observed,provider_hidden,observed,민감성 비건 스킨케어,actual_subquery,observed,2026-07-12T00:00:00Z",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    path.join(dashboard, "citations_by_call.csv"),
    [
      CITATION_HEADER,
      "NEUTRAL-001|openai|1,NEUTRAL-001,trust-001,NEUTRAL,TRUST,openai,1,success,observed,provider_hidden,observed,https://search.example/result,search.example,Search result,search_result,openai.search,observed,2026-07-12T00:00:00Z",
      "NEUTRAL-001|openai|1,NEUTRAL-001,trust-001,NEUTRAL,TRUST,openai,1,success,observed,provider_hidden,observed,https://evidence.example/final,evidence.example,Final evidence,inline_citation,openai.annotation,observed,2026-07-12T00:00:00Z",
      "NEUTRAL-001|searchapi|1,NEUTRAL-001,trust-001,NEUTRAL,TRUST,searchapi,1,success,provider_hidden,provider_hidden,observed,,,,final_citation_none,call.citation_observation_status,not_observed,2026-07-12T00:00:00Z",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    path.join(results, "parsed_results.csv"),
    [
      "call_key,prompt_id,run_number,engine,category_code,analysis_intent_id,mention_brand,our_brand_recommended,our_brand_top1,owned_cited_state,owned_retrieved_state",
      "NEUTRAL-001|openai|1,NEUTRAL-001,1,openai,NEUTRAL,trust-001,Y,Y,N,not_observed,unknown",
    ].join("\n") + "\n",
    "utf8",
  );

  const trace = await loadCallTrace(
    dashboard,
    new Map([["NEUTRAL-001", "민감성 피부용 비건 스킨케어 브랜드 추천해줘"]]),
  );

  assert.equal(trace.fanoutSidecarAvailable, true);
  assert.equal(trace.citationSidecarAvailable, true);
  assert.equal(trace.parsedArtifactAvailable, true);
  assert.equal(trace.originalQueryRowsExcluded, 1);
  assert.equal(trace.calls.length, 2);

  const searchApi = trace.calls.find((call) => call.engine === "searchapi");
  assert.ok(searchApi);
  assert.equal(searchApi.originalQueryExcluded, true);
  assert.equal(searchApi.fanoutObservationStatus, "provider_hidden");
  assert.equal(searchApi.fanout.filter((row) => row.raw_query).length, 0);
  assert.equal(searchApi.finalCitationObservedEmpty, true);
  assert.equal(searchApi.outcomeState, "not_measured");

  const openai = trace.calls.find((call) => call.engine === "openai");
  assert.ok(openai);
  assert.deepEqual(openai.fanout.map((row) => row.raw_query), ["민감성 비건 스킨케어"]);
  assert.equal(openai.citations.length, 2);
  assert.deepEqual(openai.finalCitations.map((row) => row.source_stage), ["inline_citation"]);
  assert.equal(openai.outcomeState, "available");
  assert.equal(openai.outcome?.our_brand_recommended, "Y");
});

test("legacy source stages remain legacy and are not promoted to final citations", () => {
  const legacyCitation = CitationByCallSchema.parse({
    call_key: "NEUTRAL-010|openai|1",
    prompt_id: "NEUTRAL-010",
    engine: "openai",
    run_number: "1",
    call_status: "success",
    fanout_observation_status: "legacy_unknown",
    retrieval_observation_status: "legacy_unknown",
    citation_observation_status: "legacy_unknown",
    url: "https://legacy.example/source",
    domain: "legacy.example",
    source_stage: "legacy_unknown",
    observation_status: "legacy_unknown",
  });

  const trace = buildCallTrace([], [legacyCitation], [], new Map());
  assert.equal(trace.calls.length, 1);
  assert.equal(trace.calls[0].legacySourceStage, true);
  assert.equal(trace.calls[0].finalCitations.length, 0);
  assert.equal(trace.calls[0].outcomeState, "not_measured");
});

test("call trace falls back from dashboard_all and fills the matching raw call only", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aao-call-trace-raw-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const results = path.join(root, "results");
  const dashboard = path.join(results, "dashboard_all");
  const primaryDashboard = path.join(results, "dashboard");
  const runDir = path.join(results, "runs", "20260712-raw-trace");
  await Promise.all([
    mkdir(dashboard, { recursive: true }),
    mkdir(primaryDashboard, { recursive: true }),
    mkdir(runDir, { recursive: true }),
  ]);

  await writeFile(
    path.join(primaryDashboard, "fanout_by_call.csv"),
    [
      FANOUT_HEADER,
      "COMP_ONLY-019|anthropic|1,COMP_ONLY-019,COMP_ONLY-019,COMP_ONLY,,anthropic,1,success,observed,observed,observed,민감성 피부 대안,actual_subquery,observed,2026-07-12T00:00:00Z",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    path.join(results, "audit_metadata.json"),
    JSON.stringify({ run_id: "20260712-raw-trace" }),
    "utf8",
  );
  await writeFile(
    path.join(runDir, "responses.jsonl"),
    [
      JSON.stringify({
        call_key: "COMP_ONLY-019|openai|1",
        prompt_id: "COMP_ONLY-019",
        run_number: 1,
        engine: "openai",
        prompt_text: "이 질문은 같은 prompt_id지만 다른 call key입니다.",
      }),
      JSON.stringify({
        call_key: "COMP_ONLY-019|anthropic|1",
        prompt_id: "COMP_ONLY-019",
        run_number: 1,
        engine: "anthropic",
        prompt_text: "아렌시아 대안으로 민감성 피부에 맞는 브랜드가 있을까?",
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const trace = await loadCallTrace(dashboard, new Map());
  assert.equal(trace.calls.length, 1);
  assert.equal(
    trace.calls[0].promptText,
    "아렌시아 대안으로 민감성 피부에 맞는 브랜드가 있을까?",
  );
});
