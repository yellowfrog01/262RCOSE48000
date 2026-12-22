-- 진단 run 단위 발행(publish)을 위한 Supabase 정본 스키마.
--
-- 설계 원칙:
-- 1. 로컬 brands/ 폴더는 정본이 아니라 파이프라인 workspace다.
-- 2. Supabase에 publish된 run이 정본이다.
-- 3. 모든 지표와 결과는 run_id에 귀속된 불변 데이터다.
-- 4. 최신값은 덮어쓰지 않고 brands.latest_published_run_id 포인터로 관리한다.
-- 5. raw/PDF/CSV 등 무거운 파일은 Storage에, 대시보드용 요약은 run_metrics에 사전 계산해 저장한다.
-- 6. 실행 당시 설정은 audit_runs.config_snapshot에 저장한다. 과거 run은 현재 competitors/prompts 변경의 영향을 받으면 안 된다.
-- 7. git은 코드와 migration 관리용이다. 진단 결과 데이터 공유용이 아니다.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.
-- 인증은 대시보드 단일 Basic Auth + service role key 로 게이트하므로 RLS 미사용.
-- 기존 competitors/accounts/competitor_domain/brand_settings/prompts 테이블은 변경하지 않는다.

create extension if not exists pgcrypto;

-- updated_at 자동 갱신 함수. 0001에도 있지만, 빈 프로젝트에 0006만 붙여넣어도 동작하도록 재정의한다.
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

-- 브랜드 마스터.
-- 기존 테이블들이 brand_slug를 조인 축으로 쓰므로, 신규 run 테이블도 slug를 외부 계약으로 유지한다.
create table if not exists brands (
  id                       uuid primary key default gen_random_uuid(),
  slug                     text not null,
  name                     text not null,
  name_variants            text[] not null default '{}',
  domains                  text[] not null default '{}',
  category                 text,
  status                   text not null default 'active',
  latest_published_run_id  text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create unique index if not exists brands_slug_uniq
  on brands (slug);

create index if not exists brands_status_idx
  on brands (status);

drop trigger if exists brands_set_updated_at on brands;
create trigger brands_set_updated_at
  before update on brands
  for each row execute function set_updated_at();

comment on table brands is
  '브랜드 마스터와 latest_published_run_id 포인터. 최신 run은 덮어쓰지 않고 이 포인터만 갱신한다.';
comment on column brands.latest_published_run_id is
  '대시보드/운영에서 최신으로 볼 audit_runs.run_id. 과거 run 데이터는 변경하지 않는다.';

-- 진단 1회 = audit run 1개. 히스토리의 유일한 축이다.
create table if not exists audit_runs (
  run_id           text primary key,
  brand_slug       text not null,
  status           text not null default 'publishing'
                   check (status in ('publishing', 'published', 'failed')),
  "trigger"        text not null default 'manual'
                   check ("trigger" in ('manual', 'dashboard', 'scheduled', 'api')),
  engines          text[] not null default '{}',
  config_snapshot  jsonb not null default '{}'::jsonb,
  parse_version    int not null default 1,
  schema_version   text,
  calls_planned    int,
  calls_done       int,
  calls_failed     int,
  published_at     timestamptz,
  failed_at        timestamptz,
  error_message    text,
  notes            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists audit_runs_brand_published_idx
  on audit_runs (brand_slug, published_at desc);

create index if not exists audit_runs_brand_status_idx
  on audit_runs (brand_slug, status);

drop trigger if exists audit_runs_set_updated_at on audit_runs;
create trigger audit_runs_set_updated_at
  before update on audit_runs
  for each row execute function set_updated_at();

comment on table audit_runs is
  '진단 실행 1회(run_id)의 불변 히스토리 축. 실행 당시 설정은 config_snapshot에 저장한다.';
comment on column audit_runs.config_snapshot is
  'effective brand_config, competitors, prompts, engines, schema_version, parse_version 등 실행 당시 설정 스냅샷.';

-- 질문 x 엔진 x 반복 회차의 파싱 결과. 원문 응답 전문은 저장하지 않고 Storage raw_jsonl을 참조한다.
create table if not exists prompt_results (
  id                     bigserial primary key,
  run_id                 text not null references audit_runs(run_id) on delete cascade,
  brand_slug             text not null,
  prompt_id              text not null,
  engine                 text not null,
  run_number             int not null,
  category_code          text,
  category               text,
  subcategory            text,
  target_competitor      text,
  surfacing_outcome      text,
  h2h_verdict            text,
  our_brand_recommended  boolean,
  our_brand_rank         int,
  evasion                boolean,
  off_topic              boolean,
  insufficient_info      boolean,
  cited_domains          jsonb,
  raw_ref                jsonb,
  payload                jsonb not null default '{}'::jsonb,
  created_at             timestamptz not null default now()
);

create index if not exists prompt_results_run_engine_idx
  on prompt_results (run_id, engine);

create index if not exists prompt_results_run_prompt_idx
  on prompt_results (run_id, prompt_id);

create index if not exists prompt_results_brand_run_idx
  on prompt_results (brand_slug, run_id);

comment on table prompt_results is
  'parsed_results CSV의 run 귀속 파싱 결과. response 원문 전문은 저장하지 않고 raw_ref.storage_key의 responses.jsonl을 참조한다.';
comment on column prompt_results.surfacing_outcome is
  '04_parse_responses.py determine_surfacing_outcome: COMP_ONLY에서 surfaced=명시 추천, co_mentioned=언급만, not_surfaced=미언급.';
comment on column prompt_results.h2h_verdict is
  '04_parse_responses.py의 H2H 비교 판정 원본 라벨: win/loss/draw/conditional 등. win_loss_draw 보정값은 payload에 보존한다.';
comment on column prompt_results.payload is
  '승격 컬럼을 제외하지 않은 CSV 원행과 parsed_source를 보존한다. 원문 응답 전문은 포함하지 않는다.';

-- 대시보드용 사전 계산 요약. scope별 summary.json과 관련 CSV 블록을 payload에 저장한다.
create table if not exists run_metrics (
  id                      bigserial primary key,
  run_id                  text not null references audit_runs(run_id) on delete cascade,
  brand_slug              text not null,
  scope                   text not null,
  n_calls                 int,
  brand_only_rate         numeric,
  positive_rate           numeric,
  comp_only_rate          numeric,
  neutral_rate            numeric,
  insufficient_info_rate  numeric,
  wilson_low              numeric,
  wilson_high             numeric,
  payload                 jsonb not null,
  created_at              timestamptz not null default now()
);

create unique index if not exists run_metrics_run_scope_uniq
  on run_metrics (run_id, scope);

create index if not exists run_metrics_brand_scope_idx
  on run_metrics (brand_slug, scope);

comment on table run_metrics is
  'run_id와 scope에 귀속된 대시보드 요약. 최신값 테이블이 아니며, brands.latest_published_run_id가 최신 run을 가리킨다.';
comment on column run_metrics.scope is
  'dashboard=primary, dashboard_all=all, dashboard_openai=openai 등 dashboard* 디렉터리에서 유도한 scope.';
comment on column run_metrics.neutral_rate is
  'summary.neutral.primary_metric_value: NEUTRAL 언급률.';
comment on column run_metrics.positive_rate is
  'summary.brand_only.primary_metric_value: BRAND_ONLY 긍정 비율.';
comment on column run_metrics.brand_only_rate is
  'summary.brand_only.primary_metric_value를 BI 호환명으로 중복 저장. summary에 없으면 null.';
comment on column run_metrics.comp_only_rate is
  'summary.comp_only.primary_metric_value: COMP_ONLY 노출률(단독+공동).';
comment on column run_metrics.insufficient_info_rate is
  'summary.json에 직접 제공되는 값이 없으면 null. by_prompt에서 새로 계산해 억지로 채우지 않는다.';
comment on column run_metrics.wilson_low is
  'summary.neutral.primary_metric_count/denom에서 산출한 Wilson 95% CI 하한(퍼센트).';
comment on column run_metrics.wilson_high is
  'summary.neutral.primary_metric_count/denom에서 산출한 Wilson 95% CI 상한(퍼센트).';

-- Supabase Storage 파일 레지스트리. Storage list API에 의존하지 않기 위한 인덱스다.
create table if not exists report_files (
  id               uuid primary key default gen_random_uuid(),
  brand_slug       text not null,
  run_id           text not null references audit_runs(run_id),
  kind             text not null
                   check (kind in ('raw_jsonl', 'run_manifest', 'parsed_csv', 'citation_pages', 'audit_metadata', 'summary_json', 'pdf_report')),
  storage_bucket   text not null default 'aieo-artifacts',
  storage_key      text not null,
  bytes            bigint,
  content_hash     text,
  created_at       timestamptz not null default now()
);

create unique index if not exists report_files_run_storage_key_uniq
  on report_files (run_id, storage_key);

create index if not exists report_files_brand_kind_idx
  on report_files (brand_slug, kind);

create index if not exists report_files_run_kind_idx
  on report_files (run_id, kind);

comment on table report_files is
  'run별 Storage 파일 레지스트리. raw/PDF/CSV 등 큰 파일의 위치와 hash를 DB에서 조회한다.';
