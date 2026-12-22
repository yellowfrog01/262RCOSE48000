-- 자사 브랜드 설정(도메인 + 추적 키워드)을 brand_config.json 파일 → Supabase 로 이전.
-- 경쟁자(competitors)와 동일하게, 배포 환경(Vercel 등 읽기전용/ephemeral)에서도
-- 고객이 직접 수정·영속할 수 있게 한다. 파이썬 파이프라인은 계속 brand_config.json 을
-- 읽으므로, 감사 실행 전 scripts/competitors-sync.ts --export 로 이 테이블을 JSON 으로 내보낸다.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.
-- 인증은 대시보드 단일 Basic Auth + service role key 로 게이트하므로 RLS 미사용.
--
-- 주의: brand_name / brand_name_en / product_category 등 나머지 설정은 여전히
--       brand_config.json 정본이며, 이 테이블은 brand_url + brand_keywords 오버레이만 담당.

create table if not exists brand_settings (
  brand_slug     text primary key,
  brand_url      text,
  brand_keywords text[] not null default '{}',
  updated_at     timestamptz not null default now()
);

-- updated_at 자동 갱신 (set_updated_at 함수는 0001 마이그레이션에서 정의됨)
drop trigger if exists brand_settings_set_updated_at on brand_settings;
create trigger brand_settings_set_updated_at
  before update on brand_settings
  for each row execute function set_updated_at();
