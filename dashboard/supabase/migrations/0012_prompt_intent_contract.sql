-- prompts.csv에서 생성된 intent 메타데이터를 Supabase 정본에서도 보존한다.
-- 기존 행은 읽기 호환 기본값으로 backfill하고 source_volume의 "없음"은 null로 유지한다.

alter table prompts add column if not exists intent_id text;
alter table prompts add column if not exists intent_source text;
alter table prompts add column if not exists source_volume bigint;
alter table prompts add column if not exists is_longtail boolean;
alter table prompts add column if not exists lang text;

update prompts
set
  intent_id = coalesce(intent_id, ''),
  intent_source = coalesce(intent_source, ''),
  is_longtail = coalesce(is_longtail, false),
  lang = case
    when nullif(btrim(lang), '') is not null then btrim(lang)
    when right(upper(prompt_id), 3) = '-EN' then 'en'
    when right(upper(prompt_id), 3) = '-JA' then 'ja'
    when right(upper(prompt_id), 3) = '-ZH' then 'zh'
    when right(upper(prompt_id), 3) = '-KO' then 'ko'
    else 'ko'
  end
where
  intent_id is null
  or intent_source is null
  or is_longtail is null
  or lang is null
  or btrim(lang) = '';

alter table prompts alter column intent_id set default '';
alter table prompts alter column intent_id set not null;
alter table prompts alter column intent_source set default '';
alter table prompts alter column intent_source set not null;
alter table prompts alter column is_longtail set default false;
alter table prompts alter column is_longtail set not null;
alter table prompts alter column lang set default 'ko';
alter table prompts alter column lang set not null;

comment on column prompts.intent_id is '표현 변형을 묶는 upstream intent 식별자. legacy 행은 빈 문자열.';
comment on column prompts.intent_source is 'intent 발견 출처. 예: TEMPLATE, KEYWORD, REVIEW, INQUIRY.';
comment on column prompts.source_volume is 'intent 발견 시 참고한 검색량. 중요도 가중치가 아니며 없으면 null.';
comment on column prompts.is_longtail is '롱테일 intent 여부.';
comment on column prompts.lang is 'prompt 언어 코드.';
