import assert from "node:assert/strict";
import test from "node:test";
import {
  NeutralSubcategoryRowSchema,
  OpportunityArtifactSchema,
  ParsedRunSchema,
  RawResponseSchema,
  SummarySchema,
} from "../types";

test("diagnostic schemas preserve M0-B observation and analysis metadata", () => {
  const parsed = ParsedRunSchema.parse({
    run_id: "20260712-010203",
    call_key: "NEUTRAL-001|openai|1",
    prompt_id: "NEUTRAL-001",
    run_number: "1",
    intent_id: "trust-001",
    analysis_intent_id: "trust-001",
    intent_fallback_used: "N",
    intent_source: "KEYWORD",
    source_volume: "1200",
    is_longtail: "T",
    lang: "ko",
    analysis_contract_version: "m0b-v1",
    prompt_analysis_contract_status: "complete",
    execution_surface: "provider_api",
    api_product: "openai_responses",
    search_policy: "forced",
    fanout_observation_status: "observed",
    retrieval_observation_status: "provider_hidden",
    citation_observation_status: "observed",
    owned_cited_state: "not_observed",
    owned_retrieved_state: "unknown",
  });

  assert.equal(parsed.analysis_intent_id, "trust-001");
  assert.equal(parsed.run_id, "20260712-010203");
  assert.equal(parsed.call_key, "NEUTRAL-001|openai|1");
  assert.equal(parsed.prompt_analysis_contract_status, "complete");
  assert.equal(parsed.intent_fallback_used, false);
  assert.equal(parsed.source_volume, 1200);
  assert.equal(parsed.is_longtail, true);
  assert.equal(parsed.retrieval_observation_status, "provider_hidden");
  assert.equal(parsed.owned_retrieved_state, "unknown");

  const raw = RawResponseSchema.parse({
    schema_version: "3.0",
    observation_contract_version: "m0b-v1",
    run_id: "20260712-010203",
    call_key: "NEUTRAL-001|openai|1",
    prompt_hash: "abc123",
    prompt_id: "NEUTRAL-001",
    run_number: 1,
    analysis_intent_id: "trust-001",
    intent_fallback_used: false,
    prompt_analysis_contract_status: "complete",
    execution_surface: "provider_api",
    api_product: "openai_responses",
    search_policy: "forced",
    fanout_observation_status: "observed",
    retrieval_observation_status: "provider_hidden",
    citation_observation_status: "observed",
    fanout_queries: ["식약처 인증 치료기"],
    source_observations: [
      {
        url: "https://example.com/evidence",
        title: "Evidence",
        stage: "inline_citation",
        provider_semantics: "openai.annotation",
        observation_status: "observed",
      },
    ],
  });

  assert.equal(raw.observation_contract_version, "m0b-v1");
  assert.equal(raw.prompt_analysis_contract_status, "complete");
  assert.deepEqual(raw.fanout_queries, ["식약처 인증 치료기"]);
  assert.equal(raw.source_observations[0].stage, "inline_citation");
});

test("summary schema preserves stability, call trace, and bottleneck blocks", () => {
  const summary = SummarySchema.parse({
    brand_name: "테스트 브랜드",
    stability_digest: {
      prompt_group_count: 4,
      repeat_group_count: 3,
      measured_group_count: 2,
      repeated_unmeasurable_group_count: 1,
      not_repeated_group_count: 1,
      mean_consistency: 0.875,
      stable_group_count: 1,
      mixed_group_count: 1,
      variable_group_count: 0,
      success_patterns: { repeated_failure: 1 },
      success_metrics: { mention_rate: 2 },
      citation_domain_jaccard: 0.5,
      citation_comparable_group_count: 2,
      engine_agreement: {
        status: "partial_coverage",
        agreement: 0.75,
        candidate_prompt_count: 4,
        candidate_prompt_run_groups: 8,
        common_prompt_count: 3,
        common_prompt_run_groups: 6,
        comparable_prompt_count: 2,
        comparable_prompt_run_groups: 4,
        prompt_coverage: 0.5,
        prompt_run_coverage: 0.5,
        candidate_engine_count: 2,
        candidate_engines: ["openai", "gemini"],
        engine_count: 2,
        engines: ["openai", "gemini"],
        excluded_rows: 1,
      },
      formulation_group_count: 1,
      formulation_measured_group_count: 1,
      data_quality: {
        duplicate_call_rows: 1,
        conflicting_call_count: 1,
        conflicting_call_rows: 2,
        missing_identity_rows: 0,
        excluded_rows: 2,
        unknown_outcome_rows: 3,
        unknown_contract_rows: 1,
      },
    },
    call_trace: {
      raw_call_count: 8,
      trace_record_count: 10,
      success_call_count: 7,
      non_success_call_count: 1,
      fanout_rows: 5,
      citation_rows: 3,
    },
    bottleneck_portfolio: {
      schema_version: "m2-v1",
      cards: [
        {
          bottleneck_id: "B2",
          label: "브랜드 연결 문제",
          scope_key: "NEUTRAL:TRUST",
          scope_level: "subcategory",
          category_code: "NEUTRAL",
          subcategory: "TRUST",
          valid_calls: 8,
          effective_n: 3,
          metric_key: "brand_connection",
          metric_count: 1,
          metric_denom: 4,
          metric_rate: 0.25,
          observed_fact: "자사 근거 연결이 낮음",
          limitation: "검색 후보 전체는 비공개",
          hypothesis: "브랜드 연결 근거 부족",
          action: "근거 페이지의 브랜드 연결 강화",
        },
      ],
      unassessable: [],
      scopes: [{ scope_key: "NEUTRAL:TRUST" }],
      quality: { input_rows: 8 },
      thresholds: { rate_aggregation: "engine_macro" },
    },
  });

  assert.equal(summary.stability_digest?.engine_agreement.agreement, 0.75);
  assert.equal(summary.stability_digest?.engine_agreement.prompt_coverage, 0.5);
  assert.equal(summary.stability_digest?.data_quality.conflicting_call_count, 1);
  assert.equal(summary.call_trace?.citation_rows, 3);
  assert.equal(summary.call_trace?.trace_record_count, 10);
  assert.equal(summary.bottleneck_portfolio?.cards[0].bottleneck_id, "B2");
  assert.equal(summary.bottleneck_portfolio?.thresholds.rate_aggregation, "engine_macro");
});

test("opportunity schemas preserve conflict quality and independent action denominators", () => {
  const opportunity = OpportunityArtifactSchema.parse({
    subcategory: "TRUST",
    conflicting_call_count: "2",
    conflicting_call_rows: "4",
    missing_identity_rows: "1",
  });
  const neutral = NeutralSubcategoryRowSchema.parse({
    subcategory: "TRUST",
    total_rows: "104",
    mention_rate: "3.85",
    recommendation_rate: "0",
    top1_rate: "0",
    valid_calls: "104",
    effective_n: "5",
    conflicting_call_count: "2",
    conflicting_call_rows: "4",
    missing_identity_rows: "1",
    independent_mention_rate: "80",
  });

  assert.equal(opportunity.conflicting_call_count, 2);
  assert.equal(opportunity.conflicting_call_rows, 4);
  assert.equal(opportunity.missing_identity_rows, 1);
  assert.equal(neutral.valid_calls, 104);
  assert.equal(neutral.effective_n, 5);
  assert.equal(neutral.independent_mention_rate, 80);
  assert.equal(neutral.conflicting_call_count, 2);
});
