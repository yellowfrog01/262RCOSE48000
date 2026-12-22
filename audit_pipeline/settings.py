"""Audit orchestrator settings: repo paths, env-derived tunables, and contract constants.

Every constant is defined here once. Modules that read a *tunable* (REPO_ROOT,
timeouts, enable flags, models) access it as ``settings.NAME`` at call time so a
single ``mock.patch.object(settings, NAME, ...)`` reaches every consumer.
"""

from __future__ import annotations

import os
import sys
from typing import Dict, Tuple

from common.paths import clinic_data_dir
from common.proc import which_claude as _which_claude
from tech_audit._config import get

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRANDS_DIR = str(clinic_data_dir())
STATE_FILENAME = ".audit_state.json"
STATE_SCHEMA_VERSION = 2

JUDGE_MODEL = get("AUDIT_JUDGE_MODEL", "sonnet")
REPORT_MODEL = get("AUDIT_REPORT_MODEL", "haiku")
CLAUDE_BIN = get("CLAUDE_BIN", "") or _which_claude()
JUDGE_TIMEOUT_S = int(get("AUDIT_JUDGE_TIMEOUT_S", 600))
MAX_FAILS = int(get("AUDIT_MAX_FAILS", 3))
REPORT_ENABLED = bool(get("AUDIT_REPORT_ENABLED", True))
LLM_JUDGE_ENABLED = str(get("AUDIT_LLM_JUDGE_ENABLED", False)).strip().lower() in {
    "1", "true", "yes", "on",
}
GEO_STEP_TIMEOUT_S = int(get("GEO_STEP_TIMEOUT_S", 3600))
GEO_DEFAULT_MAX_CALLS = 40
GEO_MAX_CALLS = 10_000
GEO_DEFAULT_MAX_COST_USD = 5.0

SUCCESS_STATUSES = {"success", "skipped"}
AMBIGUOUS_PAID_OUTCOME = "AMBIGUOUS_PAID_OUTCOME:"
EFFECTIVE_CONFIG_SNAPSHOT_PREFIX = ".audit_effective_config."
EFFECTIVE_CONFIG_SNAPSHOT_ENV = "AAO_EFFECTIVE_CONFIG_SNAPSHOT_SHA256"
PARSED_SCHEMA_VERSION = "parsed-results-v6"
GEO_PARSE_SCOPE_VERSION = "all-engine-parse-v1"
COLLECTOR_FINGERPRINT_VERSION = "collector-input-v2"
COLLECTOR_DEPENDENCY_PATHS: Dict[str, Tuple[str, ...]] = {
    "tech.collect": (
        "tech_audit/__init__.py",
        "tech_audit/_config.py",
        "tech_audit/checks.py",
        "tech_audit/collect.py",
        "tech_audit/discovery.py",
        "tech_audit/fetch.py",
        "tech_audit/parsers.py",
        "tech_audit/sampling.py",
        "tech_audit/requirements.txt",
        "pipeline/config.py",
        "requirements.txt",
    ),
    "blog.collect": (
        "blog_audit/__init__.py",
        "blog_audit/analyze.py",
        "blog_audit/collect.py",
        "blog_audit/crawl.py",
        "blog_audit/extract.py",
        "blog_audit/platform.py",
        "blog_audit/requirements.txt",
        # Blog collection reuses these Tech modules directly and transitively.
        "tech_audit/__init__.py",
        "tech_audit/_config.py",
        "tech_audit/fetch.py",
        "tech_audit/parsers.py",
        "tech_audit/requirements.txt",
        "pipeline/config.py",
        "requirements.txt",
    ),
}
PROMPT_EXECUTION_FIELDS = (
    "prompt_id",
    "prompt_text",
    "category_code",
    "category",
    "subcategory",
    "target_competitor",
)
PARSED_METRIC_REQUIRED_FIELDS = {
    "run_id",
    "call_key",
    "parsed_schema_version",
    "intent_id",
    "analysis_intent_id",
    "intent_fallback_used",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
    "analysis_contract_version",
    "prompt_analysis_contract_status",
    "execution_surface",
    "api_product",
    "search_policy",
    "fanout_observation_status",
    "retrieval_observation_status",
    "citation_observation_status",
    "owned_cited_state",
    "owned_retrieved_state",
    "category_code",
    "subcategory",
    "mention_brand",
    "our_brand_recommended",
    "our_brand_rank",
    "our_brand_top1",
    "our_brand_top3",
    "sentiment_to_brand",
    "recommended_brands",
    "all_mentioned_brands",
    "top1_brand",
    "target_competitor",
    "target_competitor_mentioned",
    "target_competitor_recommended",
    "target_competitor_rank",
    "target_competitor_top1",
    "win_loss_draw",
    "surfacing_outcome",
    "evasion",
    "insufficient_info",
    "insufficient_info_level",
    "insufficient_info_subject",
    "clarification_request",
    "off_topic",
    "parser_model",
    "parse_input_tokens",
    "parse_output_tokens",
    "parse_cache_read_tokens",
    "parse_cache_write_tokens",
    "parse_estimated_cost_usd",
}



def _pipeline_import_path() -> None:
    pipeline_dir = os.path.join(REPO_ROOT, "pipeline")
    if pipeline_dir not in sys.path:
        sys.path.insert(0, pipeline_dir)
