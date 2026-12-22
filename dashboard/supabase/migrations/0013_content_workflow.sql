-- Brand-scoped content workflow for the operating dashboard.
--
-- The dashboard uses a server-side Supabase service client, so tenant
-- isolation is enforced by the API/storage layer and reinforced here with a
-- required brand_slug on every row. Content workflow data has no file-backed
-- fallback: a missing table must fail closed for writes.

create table if not exists content_items (
  id               uuid primary key default gen_random_uuid(),
  brand_slug       text not null references brands(slug) on delete cascade,
  title            text not null,
  topic            text not null,
  content_type     text not null,
  length           text not null,
  goal             text not null,
  status           text not null default 'requested',
  summary          text not null default '',
  body_markdown    text not null default '',
  published_url    text,
  created_by       uuid not null references accounts(id),
  updated_by       uuid references accounts(id) on delete set null,
  version          integer not null default 1,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  constraint content_items_type_check
    check (content_type in ('guide', 'comparison', 'faq', 'case', 'care')),
  constraint content_items_length_check
    check (length in ('short', 'medium', 'long')),
  constraint content_items_status_check
    check (status in ('requested', 'drafting', 'review', 'approved', 'published', 'cancelled')),
  constraint content_items_title_length_check
    check (char_length(btrim(title)) between 1 and 200),
  constraint content_items_topic_length_check
    check (char_length(btrim(topic)) between 1 and 500),
  constraint content_items_goal_length_check
    check (char_length(btrim(goal)) between 1 and 2000),
  constraint content_items_summary_length_check
    check (char_length(summary) <= 5000),
  constraint content_items_body_length_check
    check (char_length(body_markdown) <= 200000),
  constraint content_items_published_url_length_check
    check (
      published_url is null or (
        char_length(published_url) between 1 and 2048
        and published_url ~* '^https?://'
      )
    ),
  constraint content_items_review_body_check
    check (
      status not in ('review', 'approved', 'published')
      or char_length(btrim(body_markdown)) > 0
    ),
  constraint content_items_published_url_required_check
    check (status <> 'published' or published_url is not null),
  constraint content_items_version_check
    check (version >= 1)
);

create index if not exists content_items_brand_updated_idx
  on content_items (brand_slug, updated_at desc);

create index if not exists content_items_brand_status_updated_idx
  on content_items (brand_slug, status, updated_at desc);

create index if not exists content_items_brand_type_updated_idx
  on content_items (brand_slug, content_type, updated_at desc);

-- PostgREST must never bypass the dashboard's tenant and capability checks.
alter table public.content_items enable row level security;
revoke all on table public.content_items from anon, authenticated;
grant all on table public.content_items to service_role;

drop trigger if exists content_items_set_updated_at on content_items;
create trigger content_items_set_updated_at
  before update on content_items
  for each row execute function set_updated_at();

comment on table content_items is
  '브랜드별 콘텐츠 요청·작성·검토·승인·발행 상태와 본문을 관리하는 운영 정본.';

comment on column content_items.version is
  '낙관적 잠금 버전. 수정은 brand_slug, id, 현재 version을 모두 일치시켜야 한다.';
