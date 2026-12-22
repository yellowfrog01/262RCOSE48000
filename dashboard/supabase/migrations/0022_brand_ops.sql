-- Brand ops — 운영 상태판 + 일꾼(ops/tick.py) 의 정본.
--
-- 목적: 5개 고객사 관리를 "사람이 기억해서 다음 명령을 치는" 방식에서
-- "DB 상태를 보고 일꾼이 다음 일을 하는" 방식으로 바꾼다.
--
--   brand_onboarding.status  = 온보딩 수명주기 (created … audit_ready … live)  [0021]
--   brand_ops                = live 이후 운영 사이클 + 일꾼이 계산한 다음 동작
--   ops_requests             = 상태판 버튼이 남기는 "요청". 일꾼이 다음 tick 에 집어 간다.
--   ops_events               = 일꾼·상태판이 남기는 작업 기록 (운영자 전용, 고객 비노출)
--
-- 화면(Vercel)과 일꾼(로컬 맥)은 서로를 직접 호출하지 않는다. 둘 다 이 테이블만
-- 읽고 쓴다. 일꾼을 나중에 클라우드로 옮겨도 화면은 그대로다.
--
-- brand_work_logs(0016) 와의 차이: work_logs 는 고객에게 보이는 "한 일" 기록이고,
-- ops_events 는 운영자만 보는 기계 로그다.

create table if not exists brand_ops (
  brand_slug            text primary key,

  -- 운영 사이클 설정 (상태판 set_limits 요청으로 변경)
  cycle_enabled         boolean not null default true,
  audit_interval_days   integer not null default 30,
  max_calls             integer not null default 200,
  max_cost_usd          numeric(10,2) not null default 30,
  engines               text not null default '',

  -- 일꾼이 기록하는 사실
  next_audit_at         timestamptz,
  last_audit_started_at timestamptz,
  last_audit_run_id     text,
  last_audit_cost_usd   numeric(10,4),
  last_published_run_id text,
  last_published_at     timestamptz,
  report_due_run_id     text,          -- 발행됐지만 아직 고객에게 리포트를 안 보낸 run
  report_sent_at        timestamptz,
  last_reminder_at      timestamptz,   -- 고객 리마인드(카톡) 마지막 발송 시각(사람이 체크)

  -- 실패/차단
  consecutive_failures  integer not null default 0,
  blocked_reason        text,
  blocked_at            timestamptz,
  force_next            boolean not null default false,  -- unblock 후 1회 --force 재시도

  -- 일꾼이 매 tick 계산해 두는 "다음 동작" (화면은 이걸 그대로 보여준다)
  next_action           text,
  next_action_at        timestamptz,
  next_action_note      text,
  last_tick_at          timestamptz,

  version    integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint brand_ops_interval_check check (audit_interval_days between 7 and 365),
  constraint brand_ops_max_calls_check check (max_calls between 1 and 10000),
  constraint brand_ops_max_cost_check check (max_cost_usd > 0),
  constraint brand_ops_failures_check check (consecutive_failures >= 0),
  constraint brand_ops_version_check check (version >= 1)
);

drop trigger if exists brand_ops_set_updated_at on brand_ops;
create trigger brand_ops_set_updated_at
  before update on brand_ops
  for each row execute function set_updated_at();

create table if not exists ops_requests (
  id           uuid primary key default gen_random_uuid(),
  brand_slug   text not null,
  kind         text not null,
  payload      jsonb not null default '{}'::jsonb,
  status       text not null default 'pending',
  requested_by uuid references accounts(id),
  note         text,
  result       jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,

  constraint ops_requests_kind_check check (kind in (
    'run_audit',            -- 지금 측정 (payload.mode = fresh|adopt, payload.max_calls)
    'postprocess_publish',  -- 로컬에 있는 최신 run 을 파싱·집계·발행만
    'unblock',              -- blocked 해제 + 다음 1회 --force
    'pause_cycle', 'resume_cycle',
    'report_sent',          -- 리포트 보냈음(사람 체크)
    'reminder_sent',        -- 고객 리마인드 보냈음(사람 체크)
    'set_limits'            -- payload: max_calls/max_cost_usd/audit_interval_days/next_audit_at
  )),
  constraint ops_requests_status_check check (status in (
    'pending', 'running', 'done', 'failed', 'cancelled'
  ))
);

create index if not exists ops_requests_pending_idx
  on ops_requests (status, created_at)
  where status = 'pending';
create index if not exists ops_requests_brand_idx on ops_requests (brand_slug, created_at desc);

create table if not exists ops_events (
  id         bigserial primary key,
  brand_slug text,
  level      text not null default 'info',
  kind       text not null,
  message    text not null,
  payload    jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),

  constraint ops_events_level_check check (level in ('info', 'warn', 'error', 'action'))
);

create index if not exists ops_events_brand_idx on ops_events (brand_slug, created_at desc);
create index if not exists ops_events_created_idx on ops_events (created_at desc);

alter table public.brand_ops enable row level security;
alter table public.ops_requests enable row level security;
alter table public.ops_events enable row level security;
revoke all on table public.brand_ops from anon, authenticated;
revoke all on table public.ops_requests from anon, authenticated;
revoke all on table public.ops_events from anon, authenticated;
grant all on table public.brand_ops to service_role;
grant all on table public.ops_requests to service_role;
grant all on table public.ops_events to service_role;
grant usage, select on sequence public.ops_events_id_seq to service_role;

comment on table brand_ops is
  '브랜드 운영 사이클 정본 — 일꾼(ops/tick.py)이 읽고 쓰며 상태판이 표시한다. 온보딩 단계는 brand_onboarding, 그 이후는 여기.';
comment on column brand_ops.next_action is
  '일꾼이 마지막 tick 에 계산한 다음 동작 코드. 화면은 계산하지 않고 이 값을 보여준다.';
comment on table ops_requests is
  '상태판 버튼 → 일꾼 요청 큐. 화면은 행만 남기고 실제 실행은 일꾼이 다음 tick 에 한다.';
comment on table ops_events is
  '운영자 전용 작업 기록. 고객에게 보이는 기록은 brand_work_logs.';
