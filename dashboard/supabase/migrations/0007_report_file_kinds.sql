-- Phase 4 DB-first 대시보드 전환용 publish 산출물 kind 확장.
--
-- 0006은 수정하지 않고, report_files.kind CHECK와 audit_runs.trigger CHECK만 멱등하게 교체한다.
-- raw_responses.json / raw_all.json / raw_<engine>.json, 랭킹 JSON, citation_trend.json을
-- Storage 레지스트리에 기록해 DB 모드 대시보드가 로컬 파일 없이 읽을 수 있게 한다.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.
-- 인증은 대시보드 단일 Basic Auth + service role key 로 게이트하므로 RLS 미사용.

alter table report_files
  drop constraint if exists report_files_kind_check;

alter table report_files
  add constraint report_files_kind_check
  check (kind in (
    'raw_jsonl',
    'raw_json',
    'run_manifest',
    'parsed_csv',
    'citation_pages',
    'citation_trend',
    'audit_metadata',
    'summary_json',
    'ranking_json',
    'pdf_report'
  ));

alter table audit_runs
  drop constraint if exists audit_runs_trigger_check;

alter table audit_runs
  add constraint audit_runs_trigger_check
  check ("trigger" in ('manual', 'dashboard', 'scheduled', 'api', 'backfill'));
