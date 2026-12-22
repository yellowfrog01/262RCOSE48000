-- 계정별 다중 브랜드 접근 권한.
--
-- 기존 accounts.brand_slug 는 1계정=1브랜드 호환용으로 유지한다.
-- account_brand_access 에 행이 있으면 해당 계정은 is_admin 여부와 무관하게
-- 여기에 등록된 브랜드만 접근할 수 있다.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.

create table if not exists account_brand_access (
  account_id uuid not null references accounts(id) on delete cascade,
  brand_slug text not null,
  created_at timestamptz not null default now(),
  primary key (account_id, brand_slug)
);

create index if not exists account_brand_access_brand_idx
  on account_brand_access (brand_slug);

comment on table account_brand_access is
  '계정별 다중 브랜드 접근 권한. 행이 있으면 해당 계정은 이 목록으로 접근 범위가 제한된다.';
