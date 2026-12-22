-- AI 오답 감시 저장소 (2026-11-16).
-- AI 답변이 병원에 대해 틀리게 말한 것(전화·주소·진료시간·의료진 등)을 병원 확인 정보와 대조한 결과를 회차별로 남긴다.
-- 계약: 주장(claims)·결과(findings)·기준(reference_snapshot)의 모양은 fact_watch/contracts.py(파이썬)가 정본이다.
--
--   ai_fact_checks      측정 회차(run_id)마다 한 행. 추출 상태·비용·기준 스냅샷·주장·결과.
--                       기준 해시나 대조 규칙 버전이 바뀌면 저장된 claims 로 findings 만 다시 만든다(LLM 호출 없음).
--   ai_fact_dismissals  운영자가 숨긴 결과(finding_key 단위). 같은 값이 다음 회차에 다시 나와도 숨긴 채로 둔다.
--   brand_onboarding.operator_facts  운영자가 고친 병원 정보 {key: [문자열, …]}. 고객 답변·조사값보다 앞선다.
--
-- 적용: Supabase SQL Editor 에서 이 파일 전체를 한 번에 실행한다(begin/commit 으로 묶여 있다). 여러 번 실행해도 같다.
-- 배포 순서: 상관없다. 이 표를 쓰는 코드(오답 감시 실행기·운영자 화면)는 표가 없으면 조용히 기능을 끈다.

begin;

create table if not exists ai_fact_checks (
  brand_slug         text not null,
  run_id             text not null,
  status             text not null default 'pending',
  attempts           integer not null default 0,
  last_attempt_at    timestamptz,
  checked_at         timestamptz,
  error              text,
  answers_total      integer not null default 0,
  answers_checked    integer not null default 0,
  cost_usd           numeric(10,4) not null default 0,
  model              text,
  extractor_version  text,
  reference_hash     text,
  reference_snapshot jsonb,
  claims             jsonb not null default '[]'::jsonb,
  findings           jsonb not null default '[]'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  primary key (brand_slug, run_id),
  constraint ai_fact_checks_status_check check (status in ('pending', 'done', 'failed', 'skipped')),
  constraint ai_fact_checks_attempts_check check (attempts >= 0),
  constraint ai_fact_checks_answers_check check (answers_total >= 0 and answers_checked >= 0),
  constraint ai_fact_checks_cost_check check (cost_usd >= 0),
  constraint ai_fact_checks_claims_array check (jsonb_typeof(claims) = 'array'),
  constraint ai_fact_checks_findings_array check (jsonb_typeof(findings) = 'array')
);
create index if not exists ai_fact_checks_brand_checked_idx
  on ai_fact_checks (brand_slug, checked_at desc);
create index if not exists ai_fact_checks_status_idx
  on ai_fact_checks (status) where status in ('pending', 'failed');

drop trigger if exists ai_fact_checks_set_updated_at on ai_fact_checks;
create trigger ai_fact_checks_set_updated_at
  before update on ai_fact_checks
  for each row execute function set_updated_at();

create table if not exists ai_fact_dismissals (
  brand_slug   text not null,
  finding_key  text not null,
  dismissed_by uuid references accounts(id) on delete set null,
  dismissed_at timestamptz not null default now(),
  note         text,
  primary key (brand_slug, finding_key),
  constraint ai_fact_dismissals_key_check check (finding_key ~ '^[0-9a-f]{16}$')
);

alter table public.brand_onboarding
  add column if not exists operator_facts jsonb not null default '{}'::jsonb;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'brand_onboarding_operator_facts_object'
  ) then
    alter table public.brand_onboarding
      add constraint brand_onboarding_operator_facts_object check (jsonb_typeof(operator_facts) = 'object');
  end if;
end $$;

-- RLS: service_role 전용(0021/0024 와 같은 방침)
alter table public.ai_fact_checks enable row level security;
alter table public.ai_fact_dismissals enable row level security;
revoke all on table public.ai_fact_checks from anon, authenticated;
revoke all on table public.ai_fact_dismissals from anon, authenticated;
grant all on table public.ai_fact_checks to service_role;
grant all on table public.ai_fact_dismissals to service_role;

comment on table ai_fact_checks is
  'AI 오답 감시 — 측정 회차별 주장 추출·대조 결과. findings 는 fact_watch/compare.py 가 만든다.';
comment on table ai_fact_dismissals is
  'AI 오답 감시 — 운영자가 숨긴 결과(finding_key = 항목+정규화 값 해시 16자).';
comment on column brand_onboarding.operator_facts is
  '운영자가 고친 병원 정보 {key: [문자열]}. key: address·phone·hours·staff·products·specialty·prices·branch. 고객 답변·조사값보다 앞선다.';

commit;
