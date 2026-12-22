-- Clinic auto — 병원 AI 노출 자동화 제품 스키마 확장.
--
-- 0021(brand_onboarding)·0022(brand_ops)의 check 제약을 drop 후 확장 값으로 재생성하고,
-- 문의 업로드·비밀번호 재설정·콘텐츠 확인·사이트 수정 상태·지원 기록·일꾼 하트비트·
-- 비용 원장·가입 시도 테이블을 추가한다. 모두 service_role 전용(RLS 켜고 anon/authenticated 회수).
--
-- 개인정보: 문의 원문은 어디에도 저장하지 않는다. inquiry_uploads.masked_rows 는
-- 마스킹이 끝난 행만 담으며 처리 후 비울 수 있도록 nullable 이다.

-- 1) brand_onboarding: 상태 확장 + 프롬프트 잠금 시각
alter table public.brand_onboarding
  add column if not exists prompts_locked_at timestamptz;

alter table public.brand_onboarding
  drop constraint if exists brand_onboarding_status_check;
alter table public.brand_onboarding
  add constraint brand_onboarding_status_check check (status in (
    'created', 'researching', 'research_failed',
    'awaiting_customer', 'submitted', 'operator_confirming',
    'generating', 'prompts_review', 'audit_ready', 'auditing', 'live',
    'gate', 'held'
  ));

-- 2) brand_ops: 기본값 변경 + 신규 열
alter table public.brand_ops alter column audit_interval_days set default 15;
alter table public.brand_ops alter column max_calls set default 180;
alter table public.brand_ops alter column max_cost_usd set default 8;
alter table public.brand_ops alter column engines set default 'openai,gemini,searchapi';

-- prompts: 가치 축 성적표가 읽는 02 의 value_axis 를 DB 왕복에서 잃지 않는다.
alter table public.prompts
  add column if not exists value_axis text not null default '';

alter table public.brand_ops
  add column if not exists held_reason text,
  add column if not exists content_hold_reason text,
  add column if not exists last_site_audit_at timestamptz,
  add column if not exists last_content_batch_at timestamptz,
  add column if not exists inquiry_enabled boolean not null default false,
  add column if not exists last_failure_at timestamptz;

-- 3) ops_requests.kind 확장
alter table public.ops_requests
  drop constraint if exists ops_requests_kind_check;
alter table public.ops_requests
  add constraint ops_requests_kind_check check (kind in (
    'run_audit', 'postprocess_publish', 'unblock',
    'pause_cycle', 'resume_cycle',
    'report_sent', 'reminder_sent', 'set_limits',
    'start_research', 'send_password_reset', 'process_inquiries',
    'release_hold', 'generate_content'
  ));

-- 일꾼 선점: 조건부 PATCH 로 원자적으로 잡는다(ops/worker.py claim_requests).
alter table public.ops_requests
  add column if not exists claimed_at timestamptz,
  add column if not exists claimed_by text,
  add column if not exists attempts integer not null default 0,
  add column if not exists retry_at timestamptz;

-- 4) content_items 확장
alter table public.content_items
  add column if not exists content_kind text,
  add column if not exists rationale text,
  add column if not exists image_prompts jsonb,
  add column if not exists published_url text,
  add column if not exists batch_month text,
  add column if not exists batch_slate_id text,
  add column if not exists visible_at timestamptz,
  add column if not exists qa_passed_version integer;

alter table public.content_items
  drop constraint if exists content_items_content_kind_check;
alter table public.content_items
  add constraint content_items_content_kind_check
  check (content_kind is null or content_kind in ('gap', 'strength'));

-- 월간 일괄 생성: 같은 달의 같은 주제는 한 행뿐이다. 재실행이 빠진 글만 만들게 한다.
create unique index if not exists content_items_batch_slate_idx
  on public.content_items (brand_slug, batch_month, batch_slate_id)
  where batch_month is not null;

-- 판정받은 글의 표시(qa_passed_version = version)를 지킨다. 글자가 그대로면 상태 전환(공개·승인 등)으로
-- 판이 올라가도 표시가 따라간다. 글자가 바뀌면 표시가 뒤처져 다시 판정받을 때까지 고객에게 숨겨진다.
create or replace function public.keep_batch_qa_on_unchanged_text()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.batch_month is not null
     and old.qa_passed_version = old.version
     and new.qa_passed_version is not distinct from old.qa_passed_version
     and new.title = old.title
     and new.summary = old.summary
     and new.body_markdown = old.body_markdown
     and new.image_prompts is not distinct from old.image_prompts then
    new.qa_passed_version := new.version;
  end if;
  return new;
end
$$;

drop trigger if exists content_items_keep_batch_qa on public.content_items;
create trigger content_items_keep_batch_qa
  before update on public.content_items
  for each row execute function public.keep_batch_qa_on_unchanged_text();

-- complete_content_generation 과 같되, 통과한 글의 이미지 프롬프트·판정 표시를 본문과 한 문장으로 저장한다.
-- content_items 는 수정마다 판을 올려야 하므로 표시만 따로 쓸 수 없다.
create or replace function public.complete_batch_content_generation(
  p_brand_slug text,
  p_item_id uuid,
  p_expected_version integer,
  p_actor_id uuid,
  p_run_id uuid,
  p_title text,
  p_summary text,
  p_body_markdown text,
  p_image_prompts jsonb,
  p_input_tokens integer,
  p_output_tokens integer,
  p_cost_usd numeric,
  p_output_sha256 text
)
returns setof public.content_items
language plpgsql
set search_path = public
as $$
declare
  updated_item public.content_items%rowtype;
begin
  perform 1
    from public.content_generation_runs
   where id = p_run_id
     and brand_slug = p_brand_slug
     and content_item_id = p_item_id
     and request_version = p_expected_version
     and requested_by = p_actor_id
     and status = 'running'
     and operation = 'generate'
   for update;
  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'content_generation_run_invalid';
  end if;

  update public.content_items
     set title = p_title,
         summary = p_summary,
         body_markdown = p_body_markdown,
         image_prompts = p_image_prompts,
         qa_passed_version = p_expected_version + 1,
         status = 'drafting',
         updated_by = p_actor_id,
         version = p_expected_version + 1,
         last_change_source = 'ai_generation'
   where id = p_item_id
     and brand_slug = p_brand_slug
     and batch_month is not null
     and version = p_expected_version
     and status in ('requested', 'drafting')
  returning * into updated_item;
  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'content_version_conflict';
  end if;

  update public.content_generation_runs
     set status = 'succeeded',
         output_sha256 = p_output_sha256,
         input_tokens = p_input_tokens,
         output_tokens = p_output_tokens,
         cost_usd = p_cost_usd,
         completed_at = now()
   where id = p_run_id
     and status = 'running';
  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'content_generation_run_invalid';
  end if;

  return next updated_item;
end
$$;

revoke all on function public.complete_batch_content_generation(
  text, uuid, integer, uuid, uuid, text, text, text, jsonb, integer, integer, numeric, text
) from public, anon, authenticated;
grant execute on function public.complete_batch_content_generation(
  text, uuid, integer, uuid, uuid, text, text, text, jsonb, integer, integer, numeric, text
) to service_role;

-- 통과한 글을 한 트랜잭션으로 공개한다. drafting 이라 그전에는 고객 화면·자동 승인·관련 글에 잡히지 않는다.
-- 달마다 8칸이다. 공개된 뒤 취소된 글은 칸을 차지한다(다시 채우지 않는다). 공개 전에 교체된 글은 칸이 없다.
-- 칸을 차지한 글 중 하나라도 판정 표시가 어긋나면 아무것도 바꾸지 않는다.
create or replace function public.reveal_content_batch(
  p_brand_slug text,
  p_batch_month text
) returns integer
language plpgsql
set search_path = public
as $$
declare
  occupied integer;
  judged integer;
  revealed integer;
begin
  perform 1 from public.content_items
   where brand_slug = p_brand_slug and batch_month = p_batch_month
   for update;
  select count(*),
         count(*) filter (where status = 'cancelled' or qa_passed_version = version)
    into occupied, judged
    from public.content_items
   where brand_slug = p_brand_slug
     and batch_month = p_batch_month
     and (status <> 'cancelled' or visible_at is not null);
  if occupied <> 8 or judged <> 8 then
    raise exception using errcode = 'P0001', message = 'content_batch_not_ready';
  end if;
  update public.content_items
     set status = 'review',
         visible_at = coalesce(visible_at, now()),
         version = version + 1
   where brand_slug = p_brand_slug
     and batch_month = p_batch_month
     and status = 'drafting';
  get diagnostics revealed = row_count;
  return revealed;
end;
$$;

revoke all on function public.reveal_content_batch(text, text) from public, anon, authenticated;
grant execute on function public.reveal_content_batch(text, text) to service_role;

-- 5) 신규 테이블
create table if not exists password_reset_tokens (
  id         uuid primary key default gen_random_uuid(),
  account_id uuid not null references accounts(id) on delete cascade,
  token_hash text not null,
  expires_at timestamptz not null,
  used_at    timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists password_reset_tokens_hash_idx
  on password_reset_tokens (token_hash);
create index if not exists password_reset_tokens_account_idx
  on password_reset_tokens (account_id, created_at desc);

create table if not exists inquiry_uploads (
  id           uuid primary key default gen_random_uuid(),
  brand_slug   text not null,
  consented_by uuid references accounts(id),
  consented_at timestamptz,
  consent_text_version text,                -- 동의 당시 문구 버전(dashboard/lib/clinic/inquiry-mask.ts INQUIRY_CONSENT_VERSION)
  row_count    integer not null default 0,
  masked_rows  jsonb,                       -- 마스킹된 행만. 원문 저장 금지. 처리 후 null 가능
  status       text not null default 'pending',
  error        text,
  processed_at timestamptz,
  created_at   timestamptz not null default now(),
  constraint inquiry_uploads_status_check
    check (status in ('pending', 'processing', 'done', 'failed')),
  constraint inquiry_uploads_row_count_check check (row_count >= 0)
);
create index if not exists inquiry_uploads_brand_idx
  on inquiry_uploads (brand_slug, created_at desc);
-- 한 병원에 처리 대기·처리 중인 업로드는 하나만. 동시에 두 건이 들어와도 DB 가 막는다(라우트는 409).
create unique index if not exists inquiry_uploads_one_active_idx
  on inquiry_uploads (brand_slug) where status in ('pending', 'processing');

create table if not exists inquiry_summaries (
  brand_slug  text primary key,
  summary     jsonb not null default '{}'::jsonb,
  source_rows integer not null default 0,
  updated_at  timestamptz not null default now()
);

create table if not exists content_confirmations (
  id              uuid primary key default gen_random_uuid(),
  content_item_id uuid not null references content_items(id) on delete cascade,
  account_id      uuid not null references accounts(id),
  content_hash    text not null,
  confirmed_at    timestamptz not null default now()
);
create index if not exists content_confirmations_item_idx
  on content_confirmations (content_item_id, confirmed_at desc);

create table if not exists site_fix_status (
  brand_slug text not null,
  issue_key  text not null,
  status     text not null default 'open',
  updated_at timestamptz not null default now(),
  primary key (brand_slug, issue_key),
  constraint site_fix_status_status_check check (status in ('open', 'done'))
);

create table if not exists support_log (
  id         uuid primary key default gen_random_uuid(),
  brand_slug text not null,
  kind       text not null,
  minutes    integer not null default 0,
  note       text,
  created_at timestamptz not null default now(),
  constraint support_log_minutes_check check (minutes >= 0)
);
create index if not exists support_log_brand_idx
  on support_log (brand_slug, created_at desc);

create table if not exists worker_heartbeat (
  worker_id    text primary key,
  last_seen_at timestamptz not null default now()
);

create table if not exists spend_ledger (
  id         uuid primary key default gen_random_uuid(),
  brand_slug text not null,
  stage      text not null,
  cost_usd   numeric(10,4) not null default 0,
  created_at timestamptz not null default now(),
  constraint spend_ledger_cost_check check (cost_usd >= 0)
);
create index if not exists spend_ledger_brand_idx
  on spend_ledger (brand_slug, created_at desc);

create table if not exists signup_attempts (
  id         uuid primary key default gen_random_uuid(),
  ip_hash    text not null,
  created_at timestamptz not null default now()
);
create index if not exists signup_attempts_ip_idx
  on signup_attempts (ip_hash, created_at);

-- 6) RLS: 0021/0022 와 동일 방침(service_role 전용)
alter table public.password_reset_tokens enable row level security;
alter table public.inquiry_uploads enable row level security;
alter table public.inquiry_summaries enable row level security;
alter table public.content_confirmations enable row level security;
alter table public.site_fix_status enable row level security;
alter table public.support_log enable row level security;
alter table public.worker_heartbeat enable row level security;
alter table public.spend_ledger enable row level security;
alter table public.signup_attempts enable row level security;

revoke all on table public.password_reset_tokens from anon, authenticated;
revoke all on table public.inquiry_uploads from anon, authenticated;
revoke all on table public.inquiry_summaries from anon, authenticated;
revoke all on table public.content_confirmations from anon, authenticated;
revoke all on table public.site_fix_status from anon, authenticated;
revoke all on table public.support_log from anon, authenticated;
revoke all on table public.worker_heartbeat from anon, authenticated;
revoke all on table public.spend_ledger from anon, authenticated;
revoke all on table public.signup_attempts from anon, authenticated;

grant all on table public.password_reset_tokens to service_role;
grant all on table public.inquiry_uploads to service_role;
grant all on table public.inquiry_summaries to service_role;
grant all on table public.content_confirmations to service_role;
grant all on table public.site_fix_status to service_role;
grant all on table public.support_log to service_role;
grant all on table public.worker_heartbeat to service_role;
grant all on table public.spend_ledger to service_role;
grant all on table public.signup_attempts to service_role;

comment on column inquiry_uploads.masked_rows is
  '마스킹이 끝난 문의 행만 저장. 원문(raw)은 어떤 테이블에도 저장하지 않는다.';

-- 질문 확인이 끝나면(brand_onboarding.prompts_locked_at) prompts 는 아무도 바꾸지 못한다.
-- 앱 코드의 확인-후-쓰기 사이 경쟁(승인 클릭 vs 고객 수정)을 DB 가 마지막으로 막는다.
-- 온보딩 행이 없는 기존 브랜드는 영향 없음. 운영자가 일부러 바꿀 때만 같은 트랜잭션에서
--   select set_config('app.prompts_unlock', 'on', true);
-- 를 먼저 실행한다(SQL Editor/psql 전용 — PostgREST 요청은 이 값을 줄 수 없다).
create or replace function public.prompts_locked_guard() returns trigger
language plpgsql as $$
declare
  locked boolean;
begin
  if coalesce(current_setting('app.prompts_unlock', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  select exists (
    select 1 from public.brand_onboarding
    where prompts_locked_at is not null
      and brand_slug in (case when tg_op <> 'INSERT' then old.brand_slug end,
                         case when tg_op <> 'DELETE' then new.brand_slug end)
  ) into locked;
  if locked then
    raise exception 'prompts_locked: 질문 확인이 끝난 브랜드의 질문은 바꿀 수 없습니다'
      using errcode = 'check_violation';
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists prompts_locked_guard on public.prompts;
create trigger prompts_locked_guard
  before insert or update or delete on public.prompts
  for each row execute function public.prompts_locked_guard();
