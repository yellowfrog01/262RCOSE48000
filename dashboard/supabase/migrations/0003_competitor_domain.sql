-- 경쟁자(및 자사)에 도메인(공식 사이트 URL) 필드 추가.
-- 대시보드 브랜드 탭에서 카드 클릭 → 도메인 입력 + 추적 명칭 편집을 저장하기 위함.
-- 한 브랜드가 여러 도메인을 가질 수 있어 text[] (배열)로 저장한다.
-- 자사 도메인은 brand_config.json(brand_url)/brand_settings 에 저장하므로 이 컬럼은 경쟁자 전용.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 그대로 붙여넣어 실행.
-- 코드는 컬럼이 없어도(select *) 안전하게 동작하지만, 도메인 저장은 이 마이그레이션 적용 후 가능.

alter table competitors
  add column if not exists domains text[] not null default '{}';
