-- Content meta fields for the 메타·노출 tab.
--
-- meta_title/meta_description 은 검색·AI 노출 스니펫의 정본, slug 는 발행
-- URL 경로의 정본이다. 셋 다 비우면 발행 시 제목·요약·자동 슬러그로
-- 파생되므로 기존 행은 빈 문자열 기본값으로 그대로 동작한다.

alter table content_items
  add column if not exists meta_title text not null default '',
  add column if not exists meta_description text not null default '',
  add column if not exists slug text not null default '';

alter table content_items
  drop constraint if exists content_items_meta_title_length_check;
alter table content_items
  add constraint content_items_meta_title_length_check
    check (char_length(meta_title) <= 120);

alter table content_items
  drop constraint if exists content_items_meta_description_length_check;
alter table content_items
  add constraint content_items_meta_description_length_check
    check (char_length(meta_description) <= 320);

-- slug 는 발행 파일 경로와 공개 URL에 그대로 들어간다 — 소문자·숫자·하이픈만.
alter table content_items
  drop constraint if exists content_items_slug_format_check;
alter table content_items
  add constraint content_items_slug_format_check
    check (
      slug = '' or (
        char_length(slug) <= 80
        and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
      )
    );

comment on column content_items.meta_title is
  '검색/AI 노출용 메타 제목. 비우면 발행 시 title 을 사용한다.';
comment on column content_items.meta_description is
  '검색/AI 노출용 메타 설명. 비우면 발행 시 summary 를 사용한다.';
comment on column content_items.slug is
  '발행 URL 슬러그 정본. 비우면 content_type-id 자동 슬러그를 사용한다.';
