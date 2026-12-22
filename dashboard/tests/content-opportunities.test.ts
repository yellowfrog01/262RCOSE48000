import assert from "node:assert/strict";
import test from "node:test";
import { buildCallTrace } from "../lib/runs/call-trace";
import {
  buildContentOpportunities,
  contentOpportunityScopeCandidates,
  normalizeFanoutQuery,
  type CitationPageClassification,
} from "../lib/content/opportunities";
import { canonicalCitationUrl } from "../lib/citations";
import {
  CitationByCallSchema,
  FanoutByCallSchema,
  ParsedRunSchema,
  type CitationByCall,
  type FanoutByCall,
} from "../types";

function citation(input: Partial<Record<string, unknown>>): CitationByCall {
  return CitationByCallSchema.parse({
    call_key: "NEUTRAL-001|openai|1",
    prompt_id: "NEUTRAL-001",
    analysis_intent_id: "intent-sensitive",
    category_code: "NEUTRAL",
    subcategory: "TRUST",
    engine: "openai",
    run_number: 1,
    call_status: "success",
    fanout_observation_status: "observed",
    retrieval_observation_status: "observed",
    citation_observation_status: "observed",
    observation_status: "observed",
    observed_at: "2026-07-12T00:00:00Z",
    ...input,
  });
}

function fanout(input: Partial<Record<string, unknown>>): FanoutByCall {
  return FanoutByCallSchema.parse({
    call_key: "NEUTRAL-001|openai|1",
    prompt_id: "NEUTRAL-001",
    analysis_intent_id: "intent-sensitive",
    category_code: "NEUTRAL",
    subcategory: "TRUST",
    engine: "openai",
    run_number: 1,
    call_status: "success",
    fanout_observation_status: "observed",
    retrieval_observation_status: "observed",
    citation_observation_status: "observed",
    raw_query: "민감성 피부  비건 추천",
    query_type: "actual_subquery",
    observation_status: "observed",
    observed_at: "2026-07-12T00:00:00Z",
    ...input,
  });
}

test("content opportunity guards exclude hidden calls, preserve legacy stage, drop original_query, and label small samples", () => {
  const observedCall = "NEUTRAL-001|openai|1";
  const hiddenCall = "NEUTRAL-001|perplexity|1";
  const legacyCall = "NEUTRAL-001|anthropic|1";
  const competitorUrl = "https://www.chosun.com/review/sensitive?utm_source=test";

  const fanoutRows = [
    fanout({ call_key: observedCall }),
    fanout({
      call_key: observedCall,
      raw_query: "원 질문",
      query_type: "original_query",
    }),
    fanout({
      call_key: hiddenCall,
      engine: "perplexity",
      citation_observation_status: "provider_hidden",
      raw_query: "  민감성 피부 비건 추천  ",
    }),
    fanout({
      call_key: legacyCall,
      engine: "anthropic",
      fanout_observation_status: "legacy_unknown",
      citation_observation_status: "legacy_unknown",
      raw_query: "",
      observation_status: "legacy_unknown",
    }),
  ];
  const citationRows = [
    citation({
      call_key: observedCall,
      url: competitorUrl,
      domain: "chosun.com",
      title: "경쟁A 민감성 피부 전문 리뷰",
      source_stage: "inline_citation",
    }),
    citation({
      call_key: hiddenCall,
      engine: "perplexity",
      citation_observation_status: "provider_hidden",
      url: "",
      source_stage: "final_citation_none",
      observation_status: "provider_hidden",
    }),
    citation({
      call_key: legacyCall,
      engine: "anthropic",
      fanout_observation_status: "legacy_unknown",
      retrieval_observation_status: "legacy_unknown",
      citation_observation_status: "legacy_unknown",
      url: "https://legacy.example/source",
      domain: "legacy.example",
      title: "레거시 병합 출처",
      source_stage: "legacy_unknown",
      observation_status: "legacy_unknown",
    }),
  ];
  const parsedRows = [
    ParsedRunSchema.parse({
      call_key: observedCall,
      prompt_id: "NEUTRAL-001",
      analysis_intent_id: "intent-sensitive",
      run_number: 1,
      engine: "openai",
      category_code: "NEUTRAL",
      subcategory: "TRUST",
      competitor_mentioned: "경쟁A",
    }),
    ParsedRunSchema.parse({
      // Same prompt metadata but a different call key must never enrich the evidence call.
      call_key: "NEUTRAL-001|gemini|99",
      prompt_id: "NEUTRAL-001",
      analysis_intent_id: "intent-sensitive",
      run_number: 99,
      engine: "gemini",
      category_code: "NEUTRAL",
      subcategory: "TRUST",
      competitor_mentioned: "잘못된조인",
    }),
  ];
  const trace = buildCallTrace(fanoutRows, citationRows, parsedRows, new Map());
  const page: CitationPageClassification = {
    ok: true,
    aboutOurs: false,
    aboutCompetitor: true,
    matchedOurs: [],
    matchedCompetitor: ["경쟁A"],
    subject: "competitor",
    subjectCompetitor: "경쟁A",
    form: { key: "editorial", label: "에디토리얼" },
  };
  const result = buildContentOpportunities(
    trace,
    new Map([[canonicalCitationUrl(competitorUrl), page]]),
    { name: "자사", keywords: ["자사"], domains: ["ours.example"] },
    [{ name: "경쟁A", keywords: ["경쟁A"], domains: ["comp-a.example"] }],
  );

  assert.equal(trace.originalQueryRowsExcluded, 1);
  assert.equal(result.coverage.length, 1);
  const coverage = result.coverage[0];
  assert.equal(coverage.sourceTypeKey, "news");
  assert.equal(coverage.observedCalls, 1);
  assert.equal(coverage.excludedCalls, 2);
  assert.equal(coverage.legacyUnknownRows, 1);
  assert.equal(coverage.sampleLabel, "표본 부족");
  assert.deepEqual(coverage.mentionedCompetitors, ["경쟁A"]);
  assert.equal(coverage.cells.find((cell) => cell.entityKind === "owned")?.numerator, 0);
  const competitor = coverage.cells.find((cell) => cell.entityKind === "competitor");
  assert.equal(competitor?.numerator, 1);
  assert.equal(competitor?.denominator, 1, "provider_hidden and legacy calls must not enter denominator");

  assert.equal(result.emptyKeywords.length, 1);
  const keyword = result.emptyKeywords[0];
  assert.equal(keyword.normalizedQuery, "민감성 피부 비건 추천");
  assert.equal(keyword.occurrenceCalls, 2, "case/whitespace normalization only dedupes exact normalized strings");
  assert.equal(keyword.citationObservableCalls, 1);
  assert.equal(keyword.excludedCitationCalls, 1);
  assert.equal(keyword.sampleLabel, "표본 부족");
  assert.deepEqual(keyword.engineCoverage, [
    { engine: "openai", occurrenceCalls: 1, citationObservableCalls: 1 },
    { engine: "perplexity", occurrenceCalls: 1, citationObservableCalls: 0 },
  ]);
  assert.deepEqual(keyword.callKeys, [observedCall]);
  assert.ok(!result.emptyKeywords.some((row) => row.normalizedQuery === "원 질문"));
});

test("legacy_unknown citations are never promoted into a content type", () => {
  const legacy = citation({
    call_key: "NEUTRAL-002|openai|1",
    prompt_id: "NEUTRAL-002",
    citation_observation_status: "observed",
    url: "https://www.chosun.com/legacy",
    domain: "chosun.com",
    title: "경쟁A 기사",
    source_stage: "legacy_unknown",
    observation_status: "legacy_unknown",
  });
  const trace = buildCallTrace([], [legacy], [], new Map());
  const result = buildContentOpportunities(
    trace,
    new Map(),
    { name: "자사", keywords: [], domains: [] },
    [{ name: "경쟁A", keywords: [], domains: [] }],
  );
  assert.equal(trace.calls[0].finalCitations.length, 0);
  assert.equal(result.coverage.length, 0);
});

test("fanout normalization is deliberately limited to lowercase and whitespace", () => {
  assert.equal(normalizeFanoutQuery("  Vegan   SKIN Care  "), "vegan skin care");
  assert.notEqual(normalizeFanoutQuery("비건 스킨케어"), normalizeFanoutQuery("채식주의 화장품"));
});

test("content opportunity artifact scopes preserve requested-first fallback order", () => {
  assert.deepEqual(contentOpportunityScopeCandidates("openai"), ["openai", "primary", "all"]);
  assert.deepEqual(contentOpportunityScopeCandidates("primary"), ["primary", "all"]);
  assert.deepEqual(contentOpportunityScopeCandidates("all"), ["all", "primary"]);
  assert.deepEqual(contentOpportunityScopeCandidates(""), ["primary", "all"]);
});

test("exact parsed owned_cited_state prevents a false empty-keyword gap", () => {
  const callKey = "NEUTRAL-003|openai|1";
  const trace = buildCallTrace(
    [fanout({ call_key: callKey, prompt_id: "NEUTRAL-003", raw_query: "자사 근거 질문" })],
    [
      citation({
        call_key: callKey,
        prompt_id: "NEUTRAL-003",
        url: "https://unclassified.example/evidence",
        domain: "unclassified.example",
        title: "분류 캐시 없는 근거",
        source_stage: "inline_citation",
      }),
    ],
    [
      ParsedRunSchema.parse({
        call_key: callKey,
        prompt_id: "NEUTRAL-003",
        analysis_intent_id: "intent-sensitive",
        run_number: 1,
        engine: "openai",
        category_code: "NEUTRAL",
        subcategory: "TRUST",
        owned_cited_state: "observed",
      }),
    ],
    new Map(),
  );
  const result = buildContentOpportunities(
    trace,
    new Map(),
    { name: "자사", keywords: [], domains: [] },
    [],
  );
  assert.equal(result.emptyKeywords.length, 0);
});
