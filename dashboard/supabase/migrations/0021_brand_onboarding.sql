-- Brand onboarding — 대시보드 온보딩 상태 머신 + 리서치/고객 답변 저장소.
--
-- 흐름: 운영자 계정 생성 시 리서치 잡(intake/research.py) 실행 → 고객 확인
-- 화면(3섹션) 제출 → 운영자 확정(측정 설계 번역) → 생성 CLI(팩트북·config·02)
-- → 프롬프트 검수(48h 암묵 승인) → audit → publish 로 live 전환.
--
-- brands FK 를 걸지 않는 이유: brands 행은 generating 단계의 brands-seed.ts
-- 이후에나 생기는데, 온보딩 행은 그보다 먼저(created 시점) 존재해야 한다.
-- live 전환 후에도 행은 기록으로 남고 어떤 게이팅도 하지 않는다.

create table if not exists brand_onboarding (
  brand_slug    text primary key,
  display_name  text not null,
  status        text not null default 'created',
  business_type text,

  -- 리서치 잡 산출물 (zod: ResearchPayloadSchema, lib/onboarding-contracts.ts)
  research            jsonb not null default '{}'::jsonb,
  research_started_at timestamptz,
  research_error      text,

  -- 고객 3섹션 답변 (zod: CustomerAnswersSchema)
  customer_answers jsonb not null default '{}'::jsonb,
  submitted_at     timestamptz,

  -- 운영자 번역: 경쟁사/가치 축/지역 tier/카테고리 (생성 CLI 의 입력)
  measurement_design jsonb not null default '{}'::jsonb,
  confirmed_by       uuid references accounts(id),
  confirmed_at       timestamptz,

  -- 프롬프트 검수 — content_items 의 approval_mode 와 동일한 의미론(0017).
  prompts_review_started_at timestamptz,
  prompts_approval_mode     text,
  prompts_approved_at       timestamptz,

  -- 낙관 잠금 (content-approval / factbook 패턴)
  version    integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint brand_onboarding_status_check check (status in (
    'created', 'researching', 'research_failed',
    'awaiting_customer', 'submitted', 'operator_confirming',
    'generating', 'prompts_review', 'audit_ready', 'auditing', 'live'
  )),
  constraint brand_onboarding_business_type_check check (
    business_type is null
    or business_type in ('product_brand', 'hyperlocal', 'regional_service', 'unknown')
  ),
  constraint brand_onboarding_prompts_approval_mode_check check (
    prompts_approval_mode is null
    or prompts_approval_mode in ('explicit', 'implicit')
  ),
  constraint brand_onboarding_version_check check (version >= 1)
);

create index if not exists brand_onboarding_status_idx on brand_onboarding (status);

drop trigger if exists brand_onboarding_set_updated_at on brand_onboarding;
create trigger brand_onboarding_set_updated_at
  before update on brand_onboarding
  for each row execute function set_updated_at();

alter table public.brand_onboarding enable row level security;
revoke all on table public.brand_onboarding from anon, authenticated;
grant all on table public.brand_onboarding to service_role;

comment on table brand_onboarding is
  '대시보드 온보딩 상태 머신 — 리서치 결과·고객 답변·운영자 측정 설계. live 전환 후에는 기록용.';
comment on column brand_onboarding.measurement_design is
  '운영자가 고객의 사실 답변을 측정 설계(경쟁사·가치 축·지역 tier·카테고리)로 번역한 결과. 생성 CLI(onboard-generate.ts)의 입력.';
