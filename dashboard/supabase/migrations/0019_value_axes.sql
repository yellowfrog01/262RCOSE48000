-- 가치 축(value axes) 설정 — 질문 생성·집계·콘텐츠가 공유하는 브랜드 자산.
--
-- 정본은 brands.value_axes jsonb (ValueAxesSettingSchema 로 검증):
--   { "brand_axes": [{id,label,description,evidence,keywords,weight}, ...],
--     "universal_weights": {"effect": 3, ...} }
-- 보편 5축은 코드 고정 풀이라 저장하지 않고, 브랜드 축과 가중 오버라이드만
-- 저장한다. 파이프라인은 감사 전 export 로 brand_config.json 에서 읽는다.

alter table if exists brands
  add column if not exists value_axes jsonb;

comment on column brands.value_axes is
  '브랜드 가치 축 설정 정본 — 팩트북/KB에서 도출한 후보를 담당자가 확정. 보편 5축(effect/value/safety/usability/trust)은 코드 고정.';

-- 콘텐츠가 공략하는 가치 축 — 추천→제작→제작 근거→성과 귀속을 관통하는 링크.
alter table content_items
  add column if not exists target_axis text not null default '';

alter table content_items
  drop constraint if exists content_items_target_axis_check;
alter table content_items
  add constraint content_items_target_axis_check
    check (target_axis = '' or target_axis ~ '^[a-z][a-z0-9_]{1,31}$');

comment on column content_items.target_axis is
  '이 콘텐츠가 공략하는 가치 축 id. 비면 축 미지정(구버전 아이템).';
