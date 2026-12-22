-- 프롬프트 시나리오 관리를 위한 prompts 테이블 정의.
-- 인증은 대시보드 단일 Basic Auth + service role key 로 게이트하므로 RLS 미사용.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.

create table if not exists prompts (
  id                serial primary key,
  brand_slug        text not null,
  prompt_id         text not null,
  category_code     text not null,
  category          text not null,
  subcategory       text not null default '',
  prompt_text       text not null,
  target_competitor text not null default '',
  persona           text not null default '',
  change_note       text not null default '',
  active            boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- 동일 브랜드 내에서 prompt_id는 유일해야 함
alter table prompts drop constraint if exists prompts_brand_prompt_id_unique;
alter table prompts add constraint prompts_brand_prompt_id_unique unique (brand_slug, prompt_id);

-- updated_at 자동 갱신 (set_updated_at 함수는 0001 마이그레이션에서 정의됨)
drop trigger if exists prompts_set_updated_at on prompts;
create trigger prompts_set_updated_at
  before update on prompts
  for each row execute function set_updated_at();
