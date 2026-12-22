-- Auditable AI generation, version snapshots, and publication target registry.
-- Secrets never live in these tables: credential_ref points to a server-side
-- secret, while config_json contains only non-secret routing information.

alter table public.content_items
  add column if not exists last_change_source text not null default 'manual';

do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conrelid = 'public.content_items'::regclass
       and conname = 'content_items_change_source_check'
  ) then
    alter table public.content_items
      add constraint content_items_change_source_check
      check (last_change_source in (
        'manual',
        'ai_generation',
        'ai_revision',
        'publication'
      ));
  end if;
end
$$;

create unique index if not exists content_items_id_brand_unique
  on public.content_items (id, brand_slug);

create table if not exists public.content_item_versions (
  id               bigint generated always as identity primary key,
  content_item_id  uuid not null,
  brand_slug       text not null references public.brands(slug) on delete cascade,
  content_version  integer not null,
  title            text not null,
  topic            text not null,
  content_type     text not null,
  length           text not null,
  goal             text not null,
  status           text not null,
  summary          text not null,
  body_markdown    text not null,
  published_url    text,
  change_source    text not null,
  actor_id         uuid references public.accounts(id) on delete set null,
  created_at       timestamptz not null default now(),

  constraint content_item_versions_unique
    unique (content_item_id, content_version),
  constraint content_item_versions_item_brand_fk
    foreign key (content_item_id, brand_slug)
    references public.content_items (id, brand_slug)
    on delete cascade,
  constraint content_item_versions_change_source_check
    check (change_source in (
      'manual',
      'ai_generation',
      'ai_revision',
      'publication'
    ))
);

create index if not exists content_item_versions_brand_item_idx
  on public.content_item_versions (brand_slug, content_item_id, content_version desc);

create or replace function public.enforce_content_item_version_increment()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.version <> old.version + 1 then
    raise exception using
      errcode = 'P0001',
      message = 'content_version_must_increment_by_one';
  end if;
  return new;
end
$$;

drop trigger if exists content_items_enforce_version_increment
  on public.content_items;
create trigger content_items_enforce_version_increment
  before update on public.content_items
  for each row execute function public.enforce_content_item_version_increment();

create or replace function public.snapshot_content_item_version()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT'
     or (tg_op = 'UPDATE' and new.version is distinct from old.version) then
    insert into public.content_item_versions (
      content_item_id,
      brand_slug,
      content_version,
      title,
      topic,
      content_type,
      length,
      goal,
      status,
      summary,
      body_markdown,
      published_url,
      change_source,
      actor_id,
      created_at
    ) values (
      new.id,
      new.brand_slug,
      new.version,
      new.title,
      new.topic,
      new.content_type,
      new.length,
      new.goal,
      new.status,
      new.summary,
      new.body_markdown,
      new.published_url,
      new.last_change_source,
      coalesce(new.updated_by, new.created_by),
      new.updated_at
    )
    on conflict (content_item_id, content_version) do nothing;
  end if;
  return new;
end
$$;

insert into public.content_item_versions (
  content_item_id,
  brand_slug,
  content_version,
  title,
  topic,
  content_type,
  length,
  goal,
  status,
  summary,
  body_markdown,
  published_url,
  change_source,
  actor_id,
  created_at
)
select
  id,
  brand_slug,
  version,
  title,
  topic,
  content_type,
  length,
  goal,
  status,
  summary,
  body_markdown,
  published_url,
  last_change_source,
  coalesce(updated_by, created_by),
  updated_at
from public.content_items
on conflict (content_item_id, content_version) do nothing;

drop trigger if exists content_items_snapshot_version on public.content_items;
create trigger content_items_snapshot_version
  after insert or update on public.content_items
  for each row execute function public.snapshot_content_item_version();

create table if not exists public.content_generation_runs (
  id               uuid primary key default gen_random_uuid(),
  brand_slug       text not null references public.brands(slug) on delete cascade,
  content_item_id  uuid not null,
  request_version  integer not null,
  operation        text not null,
  status           text not null default 'running',
  provider         text not null default 'anthropic',
  model            text not null,
  prompt_version   text not null,
  prompt_sha256    text not null,
  knowledge_sha256 text not null,
  output_sha256    text,
  input_tokens     integer,
  output_tokens    integer,
  cost_usd         numeric(12, 6),
  error_code       text,
  requested_by     uuid not null references public.accounts(id),
  started_at       timestamptz not null default now(),
  completed_at     timestamptz,

  constraint content_generation_runs_item_brand_fk
    foreign key (content_item_id, brand_slug)
    references public.content_items (id, brand_slug)
    on delete cascade,
  constraint content_generation_runs_item_version_fk
    foreign key (content_item_id, request_version)
    references public.content_item_versions (content_item_id, content_version)
    on delete cascade,
  constraint content_generation_runs_operation_check
    check (operation in ('generate', 'revise')),
  constraint content_generation_runs_status_check
    check (status in ('running', 'succeeded', 'failed', 'stale')),
  constraint content_generation_runs_version_check
    check (request_version >= 1),
  constraint content_generation_runs_token_check
    check (
      (input_tokens is null or input_tokens >= 0)
      and (output_tokens is null or output_tokens >= 0)
    ),
  constraint content_generation_runs_cost_check
    check (cost_usd is null or cost_usd >= 0),
  constraint content_generation_runs_hashes_check
    check (
      prompt_sha256 ~ '^[0-9a-f]{64}$'
      and knowledge_sha256 ~ '^[0-9a-f]{64}$'
      and (
        output_sha256 is null
        or output_sha256 ~ '^[0-9a-f]{64}$'
      )
    )
);

create unique index if not exists content_generation_runs_one_running_idx
  on public.content_generation_runs (content_item_id)
  where status = 'running';

create index if not exists content_generation_runs_brand_created_idx
  on public.content_generation_runs (brand_slug, started_at desc);

create table if not exists public.content_publication_targets (
  id                uuid primary key default gen_random_uuid(),
  brand_slug        text not null references public.brands(slug) on delete cascade,
  provider          text not null,
  display_name      text not null,
  enabled           boolean not null default false,
  connection_status text not null default 'unverified',
  publish_mode      text not null default 'pull_request',
  public_base_url   text,
  config_json       jsonb not null default '{}'::jsonb,
  credential_ref    text,
  verified_at       timestamptz,
  verified_by       uuid references public.accounts(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  constraint content_publication_targets_brand_provider_unique
    unique (brand_slug, provider),
  constraint content_publication_targets_provider_check
    check (provider in ('github_mdx', 'wordpress', 'manual')),
  constraint content_publication_targets_connection_check
    check (connection_status in ('unverified', 'verified', 'error')),
  constraint content_publication_targets_mode_check
    check (publish_mode in ('pull_request', 'remote_draft', 'manual')),
  constraint content_publication_targets_url_check
    check (
      public_base_url is null
      or public_base_url ~* '^https?://'
    )
);

create index if not exists content_publication_targets_brand_enabled_idx
  on public.content_publication_targets (brand_slug, enabled);

create unique index if not exists content_publication_targets_id_brand_unique
  on public.content_publication_targets (id, brand_slug);

drop trigger if exists content_publication_targets_set_updated_at
  on public.content_publication_targets;
create trigger content_publication_targets_set_updated_at
  before update on public.content_publication_targets
  for each row execute function public.set_updated_at();

create table if not exists public.content_publication_attempts (
  id               uuid primary key default gen_random_uuid(),
  brand_slug       text not null references public.brands(slug) on delete cascade,
  content_item_id  uuid not null,
  target_id        uuid not null,
  content_version  integer not null,
  idempotency_key  text not null unique,
  status           text not null default 'running',
  remote_id        text,
  remote_url       text,
  commit_sha       text,
  content_sha256   text not null,
  proposed_public_url text,
  error_code       text,
  requested_by     uuid not null references public.accounts(id),
  started_at       timestamptz not null default now(),
  completed_at     timestamptz,

  constraint content_publication_attempts_item_brand_fk
    foreign key (content_item_id, brand_slug)
    references public.content_items (id, brand_slug)
    on delete cascade,
  constraint content_publication_attempts_item_version_fk
    foreign key (content_item_id, content_version)
    references public.content_item_versions (content_item_id, content_version)
    on delete cascade,
  constraint content_publication_attempts_target_brand_fk
    foreign key (target_id, brand_slug)
    references public.content_publication_targets (id, brand_slug),
  constraint content_publication_attempts_status_check
    check (status in (
      'running',
      'awaiting_merge',
      'awaiting_deploy',
      'published',
      'failed'
    )),
  constraint content_publication_attempts_version_check
    check (content_version >= 1),
  constraint content_publication_attempts_public_url_check
    check (
      proposed_public_url is null
      or proposed_public_url ~* '^https?://'
    ),
  constraint content_publication_attempts_remote_url_check
    check (
      remote_url is null
      or remote_url ~* '^https?://'
    ),
  constraint content_publication_attempts_hashes_check
    check (
      idempotency_key ~ '^[0-9a-f]{64}$'
      and content_sha256 ~ '^[0-9a-f]{64}$'
    )
);

create index if not exists content_publication_attempts_brand_created_idx
  on public.content_publication_attempts (brand_slug, started_at desc);

create unique index if not exists content_publication_attempts_one_running_idx
  on public.content_publication_attempts (content_item_id)
  where status = 'running';

-- Existing experimental mappings are imported as disabled/unverified hints.
-- An administrator must verify the repository and credential before enabling.
insert into public.content_publication_targets (
  brand_slug,
  provider,
  display_name,
  enabled,
  connection_status,
  publish_mode,
  public_base_url,
  config_json,
  credential_ref
)
select
  seed.brand_slug,
  'github_mdx',
  'GitHub 발행 PR',
  false,
  'unverified',
  'pull_request',
  seed.public_base_url,
  jsonb_build_object(
    'repo', seed.repo,
    'branch', 'master',
    'content_dir', 'content/posts',
    'public_path', '/blog/{slug}'
  ),
  'GITHUB_TOKEN'
from (
  values
    ('clinic_alpha', 'example-org/clinic_alpha-blog', 'https://clinic-alpha-blog.example'),
    ('clinic_beta', 'example-org/clinic_beta-blog', 'https://clinic-beta-blog.example'),
    ('clinic_gamma', 'example-org/clinic_gamma-blog', 'https://clinic-gamma-blog.example'),
    ('example_clinic', 'example-org/example-blog', 'https://example-blog.example')
) as seed(brand_slug, repo, public_base_url)
join public.brands b on b.slug = seed.brand_slug
on conflict (brand_slug, provider) do nothing;

create or replace function public.complete_content_generation(
  p_brand_slug text,
  p_item_id uuid,
  p_expected_version integer,
  p_actor_id uuid,
  p_run_id uuid,
  p_title text,
  p_summary text,
  p_body_markdown text,
  p_change_source text,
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
     and (
       (operation = 'generate' and p_change_source = 'ai_generation')
       or (operation = 'revise' and p_change_source = 'ai_revision')
     )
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
         status = 'drafting',
         updated_by = p_actor_id,
         version = p_expected_version + 1,
         last_change_source = p_change_source
   where id = p_item_id
     and brand_slug = p_brand_slug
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

alter table public.content_item_versions enable row level security;
alter table public.content_generation_runs enable row level security;
alter table public.content_publication_targets enable row level security;
alter table public.content_publication_attempts enable row level security;

revoke all on table public.content_item_versions from anon, authenticated;
revoke all on table public.content_generation_runs from anon, authenticated;
revoke all on table public.content_publication_targets from anon, authenticated;
revoke all on table public.content_publication_attempts from anon, authenticated;

grant all on table public.content_item_versions to service_role;
grant all on table public.content_generation_runs to service_role;
grant all on table public.content_publication_targets to service_role;
grant all on table public.content_publication_attempts to service_role;
grant usage, select on sequence public.content_item_versions_id_seq to service_role;
revoke all on function public.complete_content_generation(
  text,
  uuid,
  integer,
  uuid,
  uuid,
  text,
  text,
  text,
  text,
  integer,
  integer,
  numeric,
  text
) from public, anon, authenticated;
grant execute on function public.complete_content_generation(
  text,
  uuid,
  integer,
  uuid,
  uuid,
  text,
  text,
  text,
  text,
  integer,
  integer,
  numeric,
  text
) to service_role;

comment on table public.content_generation_runs is
  '브랜드 범위 AI 콘텐츠 생성·수정 실행 원장. 원문 프롬프트 대신 해시와 비용만 보존한다.';
comment on table public.content_publication_targets is
  '브랜드별 비밀 제외 발행 대상. enabled+verified 대상만 운영 발행 API가 사용할 수 있다.';
comment on table public.content_publication_attempts is
  '콘텐츠 버전별 외부 발행 시도와 PR·배포 상태를 추적하는 멱등 원장.';
