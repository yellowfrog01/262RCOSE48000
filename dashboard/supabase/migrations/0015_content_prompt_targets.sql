-- Content → target-prompt attribution links.
--
-- A content item is created to move specific audit prompts. This table is the
-- single connection between the mutable content workflow and the immutable
-- audit history: attribution reads join these prompt_ids onto prompt_results
-- at render time, so no audit data is ever copied or rewritten here.
--
-- intent_id is stored alongside prompt_id because prompt wording can be
-- rewritten between audits; the intent axis survives those rewrites.

create table if not exists content_item_prompt_targets (
  id               uuid primary key default gen_random_uuid(),
  content_item_id  uuid not null references content_items(id) on delete cascade,
  brand_slug       text not null references brands(slug) on delete cascade,
  prompt_id        text not null,
  intent_id        text not null default '',
  source           text not null default 'manual',
  created_at       timestamptz not null default now(),

  constraint content_item_prompt_targets_source_check
    check (source in ('auto', 'manual')),
  constraint content_item_prompt_targets_prompt_id_check
    check (char_length(btrim(prompt_id)) between 1 and 120),
  constraint content_item_prompt_targets_intent_id_check
    check (char_length(intent_id) <= 120),
  constraint content_item_prompt_targets_unique
    unique (content_item_id, prompt_id)
);

create index if not exists content_item_prompt_targets_brand_prompt_idx
  on content_item_prompt_targets (brand_slug, prompt_id);

create index if not exists content_item_prompt_targets_item_idx
  on content_item_prompt_targets (content_item_id);

-- PostgREST must never bypass the dashboard's tenant and capability checks.
alter table public.content_item_prompt_targets enable row level security;
revoke all on table public.content_item_prompt_targets from anon, authenticated;
grant all on table public.content_item_prompt_targets to service_role;

comment on table content_item_prompt_targets is
  '콘텐츠가 공략하는 타겟 프롬프트 링크. 발행 전후 audit 성과 귀속의 유일한 연결 고리.';

comment on column content_item_prompt_targets.source is
  'auto = 토픽 추천에서 생성 시 자동 기록, manual = 운영자가 직접 태깅.';
