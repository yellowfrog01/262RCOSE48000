-- 경쟁자 관리 정본(source of truth)을 brand_config.json 파일 → Supabase 로 이전.
-- 배포 환경(Vercel 등 읽기전용/ephemeral)에서도 고객이 직접 CRUD 가능하게 함.
-- 파이썬 파이프라인은 계속 brand_config.json 을 읽으므로, 감사 실행 전
-- scripts/competitors-sync.ts --export 로 이 테이블을 JSON 으로 내보낸다.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.
-- 인증은 대시보드 단일 Basic Auth + service role key 로 게이트하므로 RLS 미사용.

create extension if not exists pgcrypto;

-- 등록된 경쟁자 (brand_config.json 의 competitors[] 대체)
create table if not exists competitors (
  id          uuid primary key default gen_random_uuid(),
  brand_slug  text not null,
  name        text not null,
  keywords    text[] not null default '{}',   -- 별칭. 파이프라인이 매칭 토큰으로 확장.
  source      text not null default 'manual',  -- manual | approved | seed
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- 브랜드 내 중복 판정은 소문자 기준 (route.ts / 파이프라인과 동일)
create unique index if not exists competitors_brand_name_uniq
  on competitors (brand_slug, lower(name));

create index if not exists competitors_brand_idx
  on competitors (brand_slug);

-- 무시한 자동탐지 후보 (competitor_review.json 의 dismissed[] 대체)
create table if not exists dismissed_competitors (
  id          uuid primary key default gen_random_uuid(),
  brand_slug  text not null,
  name        text not null,
  created_at  timestamptz not null default now()
);

create unique index if not exists dismissed_brand_name_uniq
  on dismissed_competitors (brand_slug, lower(name));

-- updated_at 자동 갱신
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists competitors_set_updated_at on competitors;
create trigger competitors_set_updated_at
  before update on competitors
  for each row execute function set_updated_at();
