-- Factbook + implicit-approval workflow.
--
-- 검수 정책 변경: 사실확인 비용을 콘텐츠 건별 검수에서 온보딩 1회(팩트북
-- 확인)로 옮긴다. review 콘텐츠는 48시간 동안 이견이 없으면 암묵 승인으로
-- 자동 전환되고, 고객의 승인 버튼은 조기 승인 수단으로만 쓰인다.

-- 1) 브랜드 팩트북 — 고객이 확인한 "콘텐츠에 쓸 수 있는 사실" 목록.
--    payload 는 대시보드 zod 스키마(FactbookPayloadSchema)로 검증된 jsonb.
--    내용이 바뀌면 version 이 올라가고, confirmed_version < version 이면
--    재확인이 필요한 상태로 표시된다.
create table if not exists brand_factbooks (
  brand_slug         text primary key references brands(slug) on delete cascade,
  payload            jsonb not null default '{}'::jsonb,
  version            integer not null default 1,
  updated_by         uuid references accounts(id),
  updated_at         timestamptz not null default now(),
  confirmed_version  integer,
  confirmed_by       uuid references accounts(id),
  confirmed_at       timestamptz,

  constraint brand_factbooks_version_check check (version >= 1),
  constraint brand_factbooks_confirmed_version_check
    check (confirmed_version is null or confirmed_version between 1 and version)
);

alter table public.brand_factbooks enable row level security;
revoke all on table public.brand_factbooks from anon, authenticated;
grant all on table public.brand_factbooks to service_role;

comment on table brand_factbooks is
  '브랜드 팩트북 — 정식 명칭·스펙·인증·허용 주장·금지 표현. 고객 확인(confirmed_*)이 건별 사실확인 검수를 대체한다.';

-- 2) 콘텐츠 승인 기록 — 명시/암묵 구분과 고객 승인 시점.
--    approval_mode: 'explicit' = 고객이 승인 버튼, 'implicit' = 48시간 경과 자동.
alter table content_items
  add column if not exists customer_approved_at timestamptz,
  add column if not exists approval_mode text;

alter table content_items
  drop constraint if exists content_items_approval_mode_check;
alter table content_items
  add constraint content_items_approval_mode_check
    check (approval_mode is null or approval_mode in ('explicit', 'implicit'));

comment on column content_items.customer_approved_at is
  '고객 명시 승인 시점 (approve 라우트). 암묵 승인이면 null.';
comment on column content_items.approval_mode is
  '승인 방식: explicit(고객 버튼 조기 승인) | implicit(48시간 무이견 자동).';
