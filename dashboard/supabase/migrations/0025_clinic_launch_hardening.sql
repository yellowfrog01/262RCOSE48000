-- 출시 전 보강. 맨 끝의 RLS 정리가 이 파일에서 만든 테이블까지 포함하도록 순서를 지킨다.

-- 1) 하루 가입 상한. 인증 없이 열린 가입이 유료 조사를 부르므로 DB 가 한 문장으로 센다.
create table if not exists signup_daily_counters (
  day           date primary key,           -- 한국시간 날짜
  count         integer not null default 0,
  alert_sent_at timestamptz,
  constraint signup_daily_counters_count_check check (count >= 0)
);

-- 자리를 잡으면 오늘의 번호(1부터), 꽉 찼으면 -1. 동시 요청도 한 행의 잠금으로 줄을 선다.
create or replace function public.claim_signup_slot(p_day date, p_cap integer)
returns integer
language plpgsql
set search_path = public
as $$
declare
  taken integer;
begin
  if p_cap <= 0 then
    return -1;
  end if;
  insert into public.signup_daily_counters as c (day, count)
  values (p_day, 1)
  on conflict (day) do update set count = c.count + 1 where c.count < p_cap
  returning count into taken;
  return coalesce(taken, -1);
end;
$$;

-- 2) 병원 정보 변경 요청. 일꾼이 집어 가지 않고 운영 보드가 닫는다.
alter table public.ops_requests
  drop constraint if exists ops_requests_kind_check;
alter table public.ops_requests
  add constraint ops_requests_kind_check check (kind in (
    'run_audit', 'postprocess_publish', 'unblock',
    'pause_cycle', 'resume_cycle',
    'report_sent', 'reminder_sent', 'set_limits',
    'start_research', 'send_password_reset', 'process_inquiries',
    'release_hold', 'generate_content', 'info_change_request'
  ));

-- 3) 다시 판정. 월간 글은 운영자도 직접 고치지 못한다. 판정 표시가 어긋난 글을 그대로 다시 판정해 통과하면 표시만 찍는다.
-- 판을 읽은 뒤 글이 바뀌었으면(version 불일치) 아무것도 바꾸지 않는다.
create or replace function public.mark_batch_content_judged(
  p_brand_slug text,
  p_item_id uuid,
  p_expected_version integer,
  p_actor_id uuid
)
returns setof public.content_items
language plpgsql
set search_path = public
as $$
declare
  updated_item public.content_items%rowtype;
begin
  update public.content_items
     set qa_passed_version = p_expected_version + 1,
         version = p_expected_version + 1,
         updated_by = p_actor_id
   where id = p_item_id
     and brand_slug = p_brand_slug
     and batch_month is not null
     and status <> 'cancelled'
     and version = p_expected_version
  returning * into updated_item;
  if not found then
    raise exception using errcode = 'P0001', message = 'content_version_conflict';
  end if;
  return next updated_item;
end
$$;

-- 4) 로그인·재설정 시도 제한. 원문 IP·이메일은 저장하지 않고 HMAC 만 남긴다. 오래된 행은 cron 이 지운다.
create table if not exists auth_attempts (
  id         uuid primary key default gen_random_uuid(),
  attempt_id uuid not null,
  kind       text not null,
  scope      text not null,
  key_hash   text not null,
  created_at timestamptz not null default now(),
  constraint auth_attempts_kind_check check (kind in ('login', 'reset')),
  constraint auth_attempts_scope_check check (scope in ('ip', 'account'))
);
create index if not exists auth_attempts_key_idx
  on auth_attempts (kind, scope, key_hash, created_at);
create index if not exists auth_attempts_attempt_idx
  on auth_attempts (attempt_id);
create index if not exists auth_attempts_created_idx
  on auth_attempts (created_at);

-- 한도 안이면 IP·계정 두 행을 남기고 시도 id 를, 넘으면 null 을 돌려준다.
-- 같은 키의 동시 요청은 잠금으로 줄을 세운다. 교착을 피하려고 정렬한 순서로 잡는다.
create or replace function public.take_auth_attempt(
  p_kind text,
  p_ip_hash text,
  p_account_hash text,
  p_ip_limit integer,
  p_account_limit integer,
  p_window_seconds integer
) returns uuid
language plpgsql
set search_path = public
as $$
declare
  since timestamptz := now() - make_interval(secs => p_window_seconds);
  key text;
  used integer;
  attempt uuid;
begin
  for key in select unnest(array['ip:' || p_ip_hash, 'account:' || p_account_hash]) order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended(p_kind || ':' || key, 0));
  end loop;
  select count(*) into used from public.auth_attempts
   where kind = p_kind and scope = 'ip' and key_hash = p_ip_hash and created_at >= since;
  if used >= p_ip_limit then
    return null;
  end if;
  select count(*) into used from public.auth_attempts
   where kind = p_kind and scope = 'account' and key_hash = p_account_hash and created_at >= since;
  if used >= p_account_limit then
    return null;
  end if;
  attempt := gen_random_uuid();
  insert into public.auth_attempts (attempt_id, kind, scope, key_hash)
  values (attempt, p_kind, 'ip', p_ip_hash), (attempt, p_kind, 'account', p_account_hash);
  return attempt;
end;
$$;

-- 마지막) RLS 정리: public 의 모든 테이블을 service_role 전용으로 닫는다.
-- 초기 마이그레이션(accounts·brands·prompts 등 11개)은 RLS 없이 만들어졌다.
-- 앱은 anon 키를 쓰지 않는다. 대시보드와 일꾼 모두 service_role 로만 접근한다.
do $$
declare
  rel record;
  fn record;
begin
  for rel in
    select c.oid::regclass as name, c.relkind
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
       and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
  loop
    if rel.relkind in ('r', 'p') then
      execute format('alter table %s enable row level security', rel.name);
    end if;
    if rel.relkind = 'S' then
      execute format('revoke all on sequence %s from anon, authenticated', rel.name);
      execute format('grant all on sequence %s to service_role', rel.name);
    else
      execute format('revoke all on table %s from anon, authenticated', rel.name);
      execute format('grant all on table %s to service_role', rel.name);
    end if;
  end loop;

  -- 함수는 기본이 PUBLIC 실행 가능이고 PostgREST 가 /rpc 로 내놓는다. 확장이 소유한 함수는 건드리지 않는다.
  -- 트리거 함수는 발동할 때 EXECUTE 권한을 보지 않으므로 회수해도 트리거는 그대로 돈다.
  for fn in
    select p.oid::regprocedure as name
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn.name);
    execute format('grant execute on function %s to service_role', fn.name);
  end loop;
end
$$;

-- 앞으로 만들 객체도 기본으로 닫는다. Supabase 는 postgres 역할의 기본 권한으로 anon 에게 열어 두기 때문이다.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;
