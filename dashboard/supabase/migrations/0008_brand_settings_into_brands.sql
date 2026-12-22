-- 브랜드 기본 설정의 정본을 brand_settings(0004)에서 brands(0006)로 통합한다.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.
-- 인증은 대시보드 단일 Basic Auth + service role key 로 게이트하므로 RLS 미사용.
--
-- 0004_brand_settings.sql 의 brand_settings 테이블은 폐기 경로다.
-- 신규 코드와 파이프라인은 brands.brand_url / brands.brand_keywords 를 읽고 쓴다.

alter table if exists brands
  add column if not exists brand_url text;

alter table if exists brands
  add column if not exists brand_keywords text[] not null default '{}';

alter table if exists brands
  alter column brand_keywords set default '{}';

do $$
begin
  if to_regclass('public.brands') is not null then
    update brands
       set brand_keywords = '{}'::text[]
     where brand_keywords is null;
  end if;
end $$;

alter table if exists brands
  alter column brand_keywords set not null;

do $$
begin
  if to_regclass('public.brands') is not null
     and to_regclass('public.brand_settings') is not null then
    execute $migrate_existing$
      update brands b
         set brand_url = coalesce(nullif(bs.brand_url, ''), b.brand_url),
             brand_keywords = case
               when coalesce(cardinality(bs.brand_keywords), 0) > 0 then bs.brand_keywords
               else b.brand_keywords
             end
        from brand_settings bs
       where b.slug = bs.brand_slug
    $migrate_existing$;

    execute $insert_missing$
      insert into brands (slug, name, brand_url, brand_keywords)
      select bs.brand_slug,
             bs.brand_slug,
             nullif(bs.brand_url, ''),
             coalesce(bs.brand_keywords, '{}'::text[])
        from brand_settings bs
       where not exists (
         select 1 from brands b where b.slug = bs.brand_slug
       )
    $insert_missing$;
  end if;
end $$;

comment on column brands.brand_url is
  '브랜드 공식 도메인/URL. 0004 brand_settings.brand_url 에서 brands로 통합된 정본 컬럼.';

comment on column brands.brand_keywords is
  '자사 판정/추적용 브랜드 키워드 배열. 0004 brand_settings.brand_keywords 에서 brands로 통합된 정본 컬럼.';
