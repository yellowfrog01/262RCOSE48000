-- Prompt timeline, slim run_metrics artifact support, and prompt text change detection.
--
-- 0001~0009 remain immutable. This migration adds nullable prompt_text_hash
-- for newly published prompt_results rows, indexes prompt timeline lookup, and
-- extends report_files.kind so dashboard CSV artifacts can live in Storage.

alter table if exists prompt_results
  add column if not exists prompt_text_hash text;

create index if not exists prompt_results_brand_prompt_run_idx
  on prompt_results (brand_slug, prompt_id, run_id);

comment on column prompt_results.prompt_text_hash is
  'sha256 of normalized prompt_text (trim + whitespace collapse). Null for legacy rows until republished.';

alter table if exists report_files
  drop constraint if exists report_files_kind_check;

alter table if exists report_files
  add constraint report_files_kind_check
  check (kind in (
    'raw_jsonl',
    'raw_json',
    'run_manifest',
    'parsed_csv',
    'dashboard_csv',
    'citation_pages',
    'citation_trend',
    'audit_metadata',
    'summary_json',
    'ranking_json',
    'pdf_report'
  ));
