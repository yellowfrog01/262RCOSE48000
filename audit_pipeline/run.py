"""Checkpointed audit orchestrator.

Each brand is protected by a process lock. Every stage records a content based
checkpoint in ``.audit_state.json`` before the next stage can start. GEO paid
work is therefore resumed, rather than repeated, after a downstream failure.

Run with::

    PYTHONPATH=. python3 -m audit_pipeline.run --all
    PYTHONPATH=. python3 -m audit_pipeline.run --brand brands/<slug>/brand_config.json

The implementation lives in sibling modules; this module is the stable entry
point and re-exports their names for ``ops/tick.py`` and existing callers:

- ``settings``        repo paths, env tunables, contract constants
- ``state``           .audit_state.json ledger, hashes, brand lock, atomic writes
- ``inputs``          stage input-hash components and runtime snapshots
- ``config_snapshot`` immutable effective brand config snapshot
- ``budget``          GEO cost estimates, actual-cost ledgers, budget gates
- ``parsed_contract`` GEO 04 parsed_results.csv validation
- ``geo_runs``        run ids, raw/parsed engine views, canonical aliases
- ``judges``          Tech/Blog verdicts, claude CLI agent runner, report
- ``stages_geo``      GEO 02-06 checkpointed stages
- ``brand``           intake discovery and one-brand orchestration
- ``cli``             argparse entry point

Patch tunables on ``audit_pipeline.settings`` and functions on the module that
calls them; patching names on this re-export module has no effect.
"""

from __future__ import annotations

import sys

from audit_pipeline.settings import (  # noqa: F401
    REPO_ROOT,
    BRANDS_DIR,
    STATE_FILENAME,
    STATE_SCHEMA_VERSION,
    JUDGE_MODEL,
    REPORT_MODEL,
    CLAUDE_BIN,
    JUDGE_TIMEOUT_S,
    MAX_FAILS,
    REPORT_ENABLED,
    LLM_JUDGE_ENABLED,
    GEO_STEP_TIMEOUT_S,
    GEO_DEFAULT_MAX_CALLS,
    GEO_MAX_CALLS,
    GEO_DEFAULT_MAX_COST_USD,
    SUCCESS_STATUSES,
    AMBIGUOUS_PAID_OUTCOME,
    EFFECTIVE_CONFIG_SNAPSHOT_PREFIX,
    EFFECTIVE_CONFIG_SNAPSHOT_ENV,
    PARSED_SCHEMA_VERSION,
    GEO_PARSE_SCOPE_VERSION,
    COLLECTOR_FINGERPRINT_VERSION,
    COLLECTOR_DEPENDENCY_PATHS,
    PROMPT_EXECUTION_FIELDS,
    PARSED_METRIC_REQUIRED_FIELDS,
    _pipeline_import_path,
)
from audit_pipeline.state import (  # noqa: F401
    _state_path,
    _sha256_file,
    _sha256_path,
    _stable_hash,
    _intake_signature,
    _read_state,
    _write_state,
    _lock_path,
    _brand_lock,
    _relative_output,
    _absolute_output,
    _checkpoint,
    _record_stage,
    _stage_action,
    _begin_stage,
    _clear_last_error_if_healthy,
    _current_stage_output,
    _atomic_copy,
    _atomic_write_json,
    _atomic_write_text,
    _atomic_write_csv,
    _sync_tree,
    _is_ambiguous_paid_outcome,
)
from audit_pipeline.inputs import (  # noqa: F401
    _collector_dependency_files,
    _collector_fingerprint,
    _collection_input_hash,
    _audit_observation_payload,
    _audit_observation_hash,
    _prompt_execution_contract_sha256,
    _audit_runtime_snapshot,
    _parser_runtime_contract,
)
from audit_pipeline.config_snapshot import (  # noqa: F401
    EffectiveConfigSnapshot,
    _load_effective_brand_config,
    _validate_effective_brand_config,
    _immutable_snapshot_file,
    _resolve_effective_config_snapshot,
    _attach_config_provenance,
)
from audit_pipeline.budget import (  # noqa: F401
    _geo_run_cost,
    _estimate_geo_cost,
    _generation_actual_cost,
    _parsed_invocation_id,
    _parse_invocation_cost,
    _remaining_geo_budget,
)
from audit_pipeline.parsed_contract import (  # noqa: F401
    _validate_parsed_output,
)
from audit_pipeline.geo_runs import (  # noqa: F401
    _new_run_id,
    _resolve_latest_run_id,
    _path_is_within,
    _select_run_raw,
    _load_json_array,
    _run_raw_by_engine,
    _materialize_run_raw_all,
    _split_parsed_engine_views,
    _publish_result_data_aliases,
    _dashboard_scope_specs,
    _sync_dashboard_aliases,
    _select_run_trace_raw,
)
from audit_pipeline.judges import (  # noqa: F401
    _md_snapshot,
    _latest_md,
    _run_llm_judge,
    run_judge,
    _run_verdict,
    _report_inputs,
    _run_report,
    run_report,
    _judge_source,
    _agent_source,
)
from audit_pipeline.stages_geo import (  # noqa: F401
    _run_pipeline_step,
    _pipeline_script,
    _geo_failure,
    _run_geo,
    run_geo,
)
from audit_pipeline.brand import (  # noqa: F401
    find_brands_with_intake,
    needs_run,
    _run_collect_stage,
    _run_judge_stage,
    _mark_no_blog,
    run_brand,
)
from audit_pipeline.cli import (  # noqa: F401
    main,
)

# Module objects historically reachable as ``run.<module>`` (tests patch their
# attributes, which is global and therefore unaffected by the split).
from blog_audit import collect as blog_collect  # noqa: F401,E402
from blog_audit import judge as blog_verdict  # noqa: F401,E402
from tech_audit import collect as tech_collect  # noqa: F401,E402
from tech_audit import judge as tech_verdict  # noqa: F401,E402


if __name__ == "__main__":
    sys.exit(main())
