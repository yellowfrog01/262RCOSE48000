-- Manual work log for the service home's "이번에 한 일" section.
--
-- Content publication and audit runs are aggregated automatically; this table
-- records everything the retainer does that the pipeline cannot see —
-- site fixes, third-party placements, entity/profile cleanups, strategy calls.
-- Rows are operator-entered and customer-visible, so text stays short and
-- link_url points at the evidence when there is one.

create table if not exists brand_work_logs (
  id           uuid primary key default gen_random_uuid(),
  brand_slug   text not null references brands(slug) on delete cascade,
  kind         text not null,
  title        text not null,
  detail       text not null default '',
  link_url     text,
  happened_on  date not null default current_date,
  created_by   uuid not null references accounts(id),
  created_at   timestamptz not null default now(),

  constraint brand_work_logs_kind_check
    check (kind in ('site_fix', 'placement', 'entity', 'consulting', 'other')),
  constraint brand_work_logs_title_check
    check (char_length(btrim(title)) between 1 and 200),
  constraint brand_work_logs_detail_check
    check (char_length(detail) <= 2000),
  constraint brand_work_logs_link_check
    check (
      link_url is null or (
        char_length(link_url) between 1 and 2048
        and link_url ~* '^https?://'
      )
    )
);

create index if not exists brand_work_logs_brand_date_idx
  on brand_work_logs (brand_slug, happened_on desc, created_at desc);

-- PostgREST must never bypass the dashboard's tenant and capability checks.
alter table public.brand_work_logs enable row level security;
revoke all on table public.brand_work_logs from anon, authenticated;
grant all on table public.brand_work_logs to service_role;

comment on table brand_work_logs is
  '파이프라인이 못 보는 수작업(사이트 수정·매체 게재·엔티티 정비 등)의 운영 기록. 홈 "한 일" 섹션 표시용.';
