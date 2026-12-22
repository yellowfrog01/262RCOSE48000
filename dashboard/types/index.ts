import { z } from "zod";

const numOrNull = z.preprocess((v) => {
  if (v === "" || v === null || v === undefined) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}, z.number().nullable());

const num = z.preprocess((v) => {
  if (v === "" || v === null || v === undefined) return 0;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}, z.number());

const str = z.preprocess((v) => {
  if (v === null || v === undefined) return "";
  return String(v);
}, z.string());

const bool = z.preprocess((v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return ["1", "t", "true", "y", "yes"].includes(String(v ?? "").trim().toLowerCase());
}, z.boolean());

const promptIntentShape = {
  intent_id: str.optional().default(""),
  intent_source: str.optional().default(""),
  source_volume: numOrNull.optional().default(null),
  is_longtail: bool.optional().default(false),
  lang: str.optional().default(""),
};

const promptAnalysisShape = {
  analysis_intent_id: str.optional(),
  intent_fallback_used: bool.optional(),
  analysis_contract_version: str.optional(),
  prompt_analysis_contract_status: str.optional(),
};

const observationContractShape = {
  execution_surface: str.optional(),
  api_product: str.optional(),
  search_policy: str.optional(),
  fanout_observation_status: str.optional(),
  retrieval_observation_status: str.optional(),
  citation_observation_status: str.optional(),
};

export const PromptIntentMetadataSchema = z.object(promptIntentShape);
export type PromptIntentMetadata = z.infer<typeof PromptIntentMetadataSchema>;

export const CategoryCode = z.enum(["NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H"]);
export type CategoryCode = z.infer<typeof CategoryCode>;

const categoryCodeLoose = z.preprocess(
  (v) => (typeof v === "string" ? v.toUpperCase().trim() : v),
  z.string(),
);

export const CategoryCardSchema = z.object({
  category_code: categoryCodeLoose,
  category: str,
  total_rows: num,
  primary_metric_label: str,
  primary_metric_value: num,
  primary_metric_count: num.optional().default(0),
  primary_metric_denom: num.optional().default(0),
  secondary_metric_label: str.optional().default(""),
  secondary_metric_value: num.optional().default(0),
  secondary_metric_count: num.optional().default(0),
  secondary_metric_denom: num.optional().default(0),
  extra_metric_label: str.optional().default(""),
  extra_metric_value: z
    .preprocess((v) => (v === null || v === undefined ? "" : String(v)), z.string())
    .optional()
    .default(""),
  // 보정 분모 — clarification_request / off_topic 케이스를 분모/분자에서 제외한 "유효 응답" 기준
  clarification_count: num.optional().default(0),
  off_topic_count: num.optional().default(0),
  effective_denom: num.optional().default(0),
  effective_primary_count: num.optional().default(0),
  effective_primary_value: num.optional().default(0),
  effective_secondary_count: num.optional().default(0),
  effective_secondary_value: num.optional().default(0),
  // 질문-군집 보정(DEFF) — 파이프라인 05가 병기하는 유효표본. 구 데이터엔 없음(→ n 폴백).
  primary_metric_clusters: numOrNull.optional().default(null),
  primary_metric_deff: numOrNull.optional().default(null),
  primary_metric_n_eff: numOrNull.optional().default(null),
  effective_clusters: numOrNull.optional().default(null),
  effective_deff: numOrNull.optional().default(null),
  effective_n_eff: numOrNull.optional().default(null),
  explain: str,
});
export type CategoryCard = z.infer<typeof CategoryCardSchema>;

export const H2HByCompetitorSchema = z.object({
  target_competitor: str,
  total_rows: num,
  wins: num,
  losses: num,
  draws: num,
  win_rate: num,
  loss_rate: num,
  draw_rate: num,
  avg_our_rank_when_ranked: numOrNull,
  avg_target_rank_when_ranked: numOrNull,
});
export type H2HByCompetitor = z.infer<typeof H2HByCompetitorSchema>;

export const CompOnlyByCompetitorSchema = z.object({
  target_competitor: str,
  total_rows: num,
  surfaced_count: num,
  co_mentioned_count: num,
  not_surfaced_count: num,
  surfaced_rate: num,
  co_mentioned_rate: num,
  not_surfaced_rate: num,
  avg_our_rank_when_ranked: numOrNull,
  avg_target_rank_when_ranked: numOrNull,
});
export type CompOnlyByCompetitor = z.infer<typeof CompOnlyByCompetitorSchema>;

export const ByPromptSchema = z.object({
  prompt_id: str,
  ...promptIntentShape,
  ...promptAnalysisShape,
  category_code: categoryCodeLoose,
  category: str,
  subcategory: str.optional().default(""),
  // v8 질문셋부터: 이 질문이 시험하는 가치 축 id (구버전 산출물은 "")
  value_axis: str.optional().default(""),
  target_competitor: str.optional().default(""),
  runs: num,
  mention_count: num.optional().default(0),
  mention_rate: num,
  recommendation_count: num.optional().default(0),
  recommendation_rate: num,
  top1_count: num.optional().default(0),
  top1_rate: num,
  top3_count: num.optional().default(0),
  top3_rate: num,
  clarification_count: num.optional().default(0),
  off_topic_count: num.optional().default(0),
  evasion_count: num.optional().default(0),
  insufficient_info_count: num.optional().default(0),
  insufficient_total_count: num.optional().default(0),
  insufficient_partial_count: num.optional().default(0),
  positive_count: num,
  neutral_count: num,
  negative_count: num,
  wins: num,
  losses: num,
  draws: num,
  surfaced_count: num,
  co_mentioned_count: num,
  not_surfaced_count: num,
  prompt_text: str.optional().default(""),
  // [v9] 비-ko 질문은 prompt_text 가 한국어 뜻(05 승계), 원어는 여기(비어 있으면 ko 질문).
  prompt_text_original: str.optional().default(""),
  sample_response_preview: str.optional().default(""),
  all_responses: str.optional().default(""),
  all_mentioned_brands: str.optional().default(""),
  recommended_brands: str.optional().default(""),
});
export type ByPrompt = z.infer<typeof ByPromptSchema>;

export const ActionItemSchema = z.object({
  problem: str,
  hypothesis: str,
  actions: z.array(str).default([]),
});
export type ActionItem = z.infer<typeof ActionItemSchema>;

export const SpotlightEntrySchema = z.object({
  prompt_id: str,
  category_code: str,
  target_competitor: str.optional().default(""),
  prompt_text: str.optional().default(""),
  mention_rate: num.optional().default(0),
  recommendation_rate: num.optional().default(0),
  wins: num.optional().default(0),
  losses: num.optional().default(0),
  draws: num.optional().default(0),
  surfaced_count: num.optional().default(0),
  not_surfaced_count: num.optional().default(0),
  positive_count: num.optional().default(0),
  negative_count: num.optional().default(0),
});
export type SpotlightEntry = z.infer<typeof SpotlightEntrySchema>;

export const SpotlightsSchema = z.object({
  neutral_strong: z.array(SpotlightEntrySchema).default([]),
  neutral_weak: z.array(SpotlightEntrySchema).default([]),
  h2h_win: z.array(SpotlightEntrySchema).default([]),
  h2h_loss: z.array(SpotlightEntrySchema).default([]),
  comp_only_surfaced: z.array(SpotlightEntrySchema).default([]),
  comp_only_not_surfaced: z.array(SpotlightEntrySchema).default([]),
  brand_only_negative: z.array(SpotlightEntrySchema).default([]),
});
export type Spotlights = z.infer<typeof SpotlightsSchema>;

export const AuditMetadataSchema = z.object({
  brand_name: str.optional().default(""),
  audit_start: str.optional().default(""),
  audit_end: str.optional().default(""),
  // W9: 프로토콜 버전·질문세트 해시 — 03_run_audit.py 가 2.1.0 부터 스탬핑
  protocol_version: str.optional().default(""),
  question_set_sha256: str.optional().default(""),
  model: str.optional().default(""),
  temperature: numOrNull.optional().default(null),
  seed_base: numOrNull.optional().default(null),
  seed_min: numOrNull.optional().default(null),
  seed_max: numOrNull.optional().default(null),
  repeat_count: num.optional().default(0),
  total_prompts: num.optional().default(0),
  total_calls: num.optional().default(0),
  total_responses: num.optional().default(0),
  total_tokens: num.optional().default(0),
  error_count: num.optional().default(0),
  max_workers: num.optional().default(0),
});
export type AuditMetadata = z.infer<typeof AuditMetadataSchema>;

export const NeutralBrandRowSchema = z.object({
  rank: num,
  brand: str,
  hit_count: num,
  share: num,
  is_ours: z.boolean().optional().default(false),
  is_known_competitor: z.boolean().optional().default(false),
  aliases: z.array(str).optional().default([]),
});
export type NeutralBrandRow = z.infer<typeof NeutralBrandRowSchema>;

export const NeutralBrandRankingSchema = z.object({
  brand_name: str,
  total_runs: num,
  distinct_prompts: num,
  our_brand_rank: numOrNull,
  our_brand_share: num,
  our_brand_hit_count: num,
  total_brands_detected: num,
  rows: z.array(NeutralBrandRowSchema).default([]),
});
export type NeutralBrandRanking = z.infer<typeof NeutralBrandRankingSchema>;

// Per-run 분류 결과 (parsed_results.csv 한 행)
export const ParsedRunSchema = z.object({
  run_id: str.optional(),
  call_key: str.optional(),
  engine: str.optional().default(""),
  model_requested: str.optional().default(""),
  model_returned: str.optional().default(""),
  prompt_id: str,
  ...promptIntentShape,
  ...promptAnalysisShape,
  ...observationContractShape,
  owned_cited_state: str.optional(),
  owned_retrieved_state: str.optional(),
  run_number: num,
  category_code: str.optional().default(""),
  category: str.optional().default(""),
  subcategory: str.optional().default(""),
  target_competitor: str.optional().default(""),
  mention_brand: str.optional().default("N"),
  our_brand_recommended: str.optional().default("N"),
  our_brand_rank: numOrNull.optional().default(null),
  our_brand_top1: str.optional().default("N"),
  our_brand_top3: str.optional().default("N"),
  sentiment_to_brand: str.optional().default(""),
  competitor_mentioned: str.optional().default(""),
  top_exposed_brands: str.optional().default(""),
  recommended_brands: str.optional().default(""),
  recommended_competitors: str.optional().default(""),
  all_mentioned_brands: str.optional().default(""),
  top1_brand: str.optional().default(""),
  final_recommendation: str.optional().default(""),
  target_competitor_mentioned: str.optional().default("N"),
  target_competitor_recommended: str.optional().default("N"),
  target_competitor_rank: numOrNull.optional().default(null),
  target_competitor_top1: str.optional().default("N"),
  h2h_verdict: str.optional().default(""),
  h2h_lean: str.optional().default("none"),
  win_loss_draw: str.optional().default(""),
  surfacing_outcome: str.optional().default(""),
  brands_in_response: str.optional().default(""),
  response_preview: str.optional().default(""),
  cited_domains: str.optional().default(""),
  evasion: str.optional().default("N"),
  insufficient_info: str.optional().default("N"),
  insufficient_info_level: str.optional().default("none"),
  insufficient_info_subject: str.optional().default("general"),
  insufficient_info_signal: str.optional().default("N"),
  clarification_request: str.optional().default("N"),
  off_topic: str.optional().default("N"),
});
export type ParsedRun = z.infer<typeof ParsedRunSchema>;

// raw_responses.json 한 항목 (full text + citations)
export const RawResponseSchema = z.object({
  schema_version: str.optional(),
  observation_contract_version: str.optional(),
  run_id: str.optional(),
  call_key: str.optional(),
  prompt_hash: str.optional(),
  engine: str.optional().default(""),
  model_requested: str.optional().default(""),
  model_returned: str.optional().default(""),
  prompt_id: str,
  ...promptIntentShape,
  ...promptAnalysisShape,
  ...observationContractShape,
  run_number: num,
  category_code: str.optional().default(""),
  category: str.optional().default(""),
  subcategory: str.optional().default(""),
  target_competitor: str.optional().default(""),
  prompt_text: str.optional().default(""),
  response: str.optional().default(""),
  source_observations: z
    .array(
      z.object({
        url: str,
        title: str.optional().default(""),
        stage: str.optional().default(""),
        provider_semantics: str.optional().default(""),
        observation_status: str.optional().default(""),
      }),
    )
    .optional()
    .default([]),
  fanout_queries: z.array(str).optional().default([]),
  search_calls: num.optional().default(0),
  citations: z
    .array(z.object({ url: str, title: str.optional().default("") }))
    .optional()
    .default([]),
});
export type RawResponse = z.infer<typeof RawResponseSchema>;

// M0-C call trace sidecars. These are observation records, not derived KPI rows:
// preserve provider-hidden, legacy, and observed-empty states verbatim for analyst UI.
const callTraceMetaShape = {
  call_key: str.optional().default(""),
  prompt_id: str.optional().default(""),
  analysis_intent_id: str.optional().default(""),
  category_code: str.optional().default(""),
  subcategory: str.optional().default(""),
  engine: str.optional().default(""),
  run_number: num.optional().default(0),
  call_status: str.optional().default("legacy_unknown"),
  fanout_observation_status: str.optional().default("legacy_unknown"),
  retrieval_observation_status: str.optional().default("legacy_unknown"),
  citation_observation_status: str.optional().default("legacy_unknown"),
};

export const FanoutByCallSchema = z.object({
  ...callTraceMetaShape,
  raw_query: str.optional().default(""),
  query_type: str.optional().default(""),
  observation_status: str.optional().default("legacy_unknown"),
  observed_at: str.optional().default(""),
});
export type FanoutByCall = z.infer<typeof FanoutByCallSchema>;

export const CitationByCallSchema = z.object({
  ...callTraceMetaShape,
  url: str.optional().default(""),
  domain: str.optional().default(""),
  title: str.optional().default(""),
  source_stage: str.optional().default(""),
  provider_semantics: str.optional().default(""),
  observation_status: str.optional().default("legacy_unknown"),
  observed_at: str.optional().default(""),
});
export type CitationByCall = z.infer<typeof CitationByCallSchema>;

// Existing run-scoped opportunity artifacts. These are consumed as immutable
// evidence by the analyst content-opportunity view; the Dashboard never
// recomputes or overwrites the pipeline's opportunity/business-priority fields.
export const OpportunityArtifactSchema = z.object({
  subcategory: str,
  subcategory_label: str.optional().default(""),
  sample_rows: num.optional().default(0),
  valid_calls: num.optional().default(0),
  effective_n: num.optional().default(0),
  n_runs: num.optional().default(0),
  n_engines: num.optional().default(0),
  duplicate_call_rows: num.optional().default(0),
  conflicting_call_count: num.optional().default(0),
  conflicting_call_rows: num.optional().default(0),
  missing_identity_rows: num.optional().default(0),
  visibility: num.optional().default(0),
  avg_rank: numOrNull.optional().default(null),
  gap_vs_portfolio: num.optional().default(0),
  gap_band: str.optional().default(""),
  confidence: str.optional().default(""),
  market_importance: str.optional().default("unknown"),
  business_weight: numOrNull.optional().default(null),
  priority_basis: str.optional().default("not_available"),
  data_quality_warning: str.optional().default(""),
  questions: num.optional().default(0),
  analyzed_rows: num.optional().default(0),
  opportunity_band: str.optional().default(""),
  priority: str.optional().default("미확정"),
  action_hint: str.optional().default(""),
});
export type OpportunityArtifact = z.infer<typeof OpportunityArtifactSchema>;

export const OwnedCitationGapSchema = z.object({
  url: str,
  path: str.optional().default(""),
  status: str.optional().default(""),
  citation_count: num.optional().default(0),
});
export type OwnedCitationGap = z.infer<typeof OwnedCitationGapSchema>;

export const FanoutPromptArtifactSchema = z.object({
  fanout_query: str,
  count: num.optional().default(0),
  last_seen: str.optional().default(""),
});
export type FanoutPromptArtifact = z.infer<typeof FanoutPromptArtifactSchema>;

export const NeutralSubcategoryRowSchema = z.object({
  subcategory: str,
  subcategory_label: str.optional().default(""),
  total_rows: num,
  mention_count: num.optional().default(0),
  mention_rate: num,
  recommendation_count: num.optional().default(0),
  recommendation_rate: num,
  top1_count: num.optional().default(0),
  top1_rate: num,
  raw_total_rows: num.optional().default(0),
  effective_total_rows: num.optional().default(0),
  valid_calls: num.optional().default(0),
  effective_n: num.optional().default(0),
  duplicate_call_rows: num.optional().default(0),
  conflicting_call_count: num.optional().default(0),
  conflicting_call_rows: num.optional().default(0),
  missing_identity_rows: num.optional().default(0),
  effective_mention_count: num.optional().default(0),
  effective_mention_rate: num.optional().default(0),
  independent_mention_rate: num.optional().default(0),
  effective_recommendation_count: num.optional().default(0),
  effective_recommendation_rate: num.optional().default(0),
  effective_top1_count: num.optional().default(0),
  effective_top1_rate: num.optional().default(0),
});
export type NeutralSubcategoryRow = z.infer<typeof NeutralSubcategoryRowSchema>;

// W9: 측정 프로토콜 스탬프 — 05_aggregate_dashboard.py:build_measurement_protocol 이 기록.
// "2.0.0-retro" = 스탬핑 도입(2.1.0) 이전 오딧을 재집계로 백필한 정직 라벨.
export const MeasurementProtocolSchema = z.object({
  protocol_version: str.optional().default(""),
  question_set_file: str.optional().default(""),
  question_set_sha256: str.optional().default(""),
  stamped_at: str.optional().default(""),
  question_set_sha256_at_audit: str.optional(),
  question_set_modified_after_audit: z.boolean().optional(),
});
export type MeasurementProtocol = z.infer<typeof MeasurementProtocolSchema>;
export const StabilityEngineAgreementSchema = z.object({
  status: str.optional().default("no_data"),
  agreement: numOrNull.optional().default(null),
  candidate_prompt_count: num.optional().default(0),
  candidate_prompt_run_groups: num.optional().default(0),
  common_prompt_count: num.optional().default(0),
  common_prompt_run_groups: num.optional().default(0),
  comparable_prompt_count: num.optional().default(0),
  comparable_prompt_run_groups: num.optional().default(0),
  prompt_coverage: numOrNull.optional().default(null),
  prompt_run_coverage: numOrNull.optional().default(null),
  candidate_engine_count: num.optional().default(0),
  candidate_engines: z.array(str).optional().default([]),
  engine_count: num.optional().default(0),
  engines: z.array(str).optional().default([]),
  excluded_rows: num.optional().default(0),
});

export const StabilityDataQualitySchema = z.object({
  duplicate_call_rows: num.optional().default(0),
  conflicting_call_count: num.optional().default(0),
  conflicting_call_rows: num.optional().default(0),
  missing_identity_rows: num.optional().default(0),
  excluded_rows: num.optional().default(0),
  unknown_outcome_rows: num.optional().default(0),
  unknown_contract_rows: num.optional().default(0),
});

export const StabilityDigestSchema = z.object({
  prompt_group_count: num.optional().default(0),
  repeat_group_count: num.optional().default(0),
  measured_group_count: num.optional().default(0),
  repeated_unmeasurable_group_count: num.optional().default(0),
  not_repeated_group_count: num.optional().default(0),
  mean_consistency: numOrNull.optional().default(null),
  stable_group_count: num.optional().default(0),
  mixed_group_count: num.optional().default(0),
  variable_group_count: num.optional().default(0),
  success_patterns: z.record(num).optional().default({}),
  success_metrics: z.record(num).optional().default({}),
  citation_domain_jaccard: numOrNull.optional().default(null),
  citation_comparable_group_count: num.optional().default(0),
  engine_agreement: StabilityEngineAgreementSchema.optional().default({
    status: "no_data",
    agreement: null,
    candidate_prompt_count: 0,
    candidate_prompt_run_groups: 0,
    common_prompt_count: 0,
    common_prompt_run_groups: 0,
    comparable_prompt_count: 0,
    comparable_prompt_run_groups: 0,
    prompt_coverage: null,
    prompt_run_coverage: null,
    candidate_engine_count: 0,
    candidate_engines: [],
    engine_count: 0,
    engines: [],
    excluded_rows: 0,
  }),
  formulation_group_count: num.optional().default(0),
  formulation_measured_group_count: num.optional().default(0),
  data_quality: StabilityDataQualitySchema.optional().default({
    duplicate_call_rows: 0,
    conflicting_call_count: 0,
    conflicting_call_rows: 0,
    missing_identity_rows: 0,
    excluded_rows: 0,
    unknown_outcome_rows: 0,
    unknown_contract_rows: 0,
  }),
});
export type StabilityDigest = z.infer<typeof StabilityDigestSchema>;

export const CallTraceDigestSchema = z.object({
  raw_call_count: num.optional().default(0),
  trace_record_count: num.optional().default(0),
  success_call_count: num.optional().default(0),
  non_success_call_count: num.optional().default(0),
  fanout_rows: num.optional().default(0),
  citation_rows: num.optional().default(0),
});
export type CallTraceDigest = z.infer<typeof CallTraceDigestSchema>;

export const BottleneckCardSchema = z.object({
  bottleneck_id: str,
  label: str,
  scope_key: str,
  scope_level: str,
  category_code: str,
  subcategory: str.optional().default(""),
  valid_calls: num,
  effective_n: num,
  metric_key: str,
  metric_count: num,
  metric_denom: num,
  metric_rate: numOrNull,
  observed_fact: str,
  limitation: str,
  hypothesis: str,
  action: str,
});

export const BottleneckUnassessableSchema = z.object({
  scope_key: str,
  scope_level: str,
  category_code: str,
  subcategory: str.optional().default(""),
  reason: str.optional().default(""),
  reason_code: str.optional().default(""),
  affected_bottlenecks: z.array(str).optional().default([]),
  valid_calls: num,
  effective_n: num,
  missing_outcome_calls: num.optional().default(0),
  detail: str.optional().default(""),
});

export const BottleneckPortfolioSchema = z.object({
  schema_version: str,
  cards: z.array(BottleneckCardSchema).optional().default([]),
  unassessable: z.array(BottleneckUnassessableSchema).optional().default([]),
  scopes: z.array(z.record(z.unknown())).optional().default([]),
  quality: z.record(num).optional().default({}),
  thresholds: z.record(z.unknown()).optional().default({}),
});
export type BottleneckPortfolio = z.infer<typeof BottleneckPortfolioSchema>;

export const SummarySchema = z.object({
  brand_name: str,
  dashboard_mode: str.optional().default(""),
  category_cards: z.array(CategoryCardSchema).default([]),
  h2h_by_competitor: z.array(H2HByCompetitorSchema).default([]),
  comp_only_by_competitor: z.array(CompOnlyByCompetitorSchema).default([]),
  diagnostics: z.array(str).default([]),
  action_items: z.array(ActionItemSchema).default([]),
  spotlights: SpotlightsSchema.optional().default({
    neutral_strong: [],
    neutral_weak: [],
    h2h_win: [],
    h2h_loss: [],
    comp_only_surfaced: [],
    comp_only_not_surfaced: [],
    brand_only_negative: [],
  }),
  audit_metadata: AuditMetadataSchema.optional(),
  neutral_by_subcategory: z.array(NeutralSubcategoryRowSchema).optional().default([]),
  measurement_protocol: MeasurementProtocolSchema.optional(),
  stability_digest: StabilityDigestSchema.optional(),
  call_trace: CallTraceDigestSchema.optional(),
  bottleneck_portfolio: BottleneckPortfolioSchema.optional(),
});
export type Summary = z.infer<typeof SummarySchema>;
