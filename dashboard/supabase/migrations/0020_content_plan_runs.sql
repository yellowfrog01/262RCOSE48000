-- 콘텐츠 생성 계획(ContentPlanV2)·QA 결과 스냅샷 — 실행 원장에 붙인다.
--
-- content_items 는 버전 증가 강제 트리거(0014) 때문에 계획만 따로 갱신할 수
-- 없다. 계획은 "실행 당시의 결정"이므로 content_generation_runs 에 저장하고,
-- 화면은 아이템별 최신 성공 run 의 plan_json 을 읽는다. 운영자 계획 승인
-- UI가 생기면 그때 content_items.content_plan 정본 칼럼을 별도로 도입한다.

alter table if exists content_generation_runs
  add column if not exists plan_json jsonb,
  add column if not exists qa_json jsonb;

comment on column content_generation_runs.plan_json is
  '실행 당시 ContentPlanV2 스냅샷(제목 후보·목차 섹션 계약·제품 비중 정책). 계획 없이 생성된 run 은 null.';
comment on column content_generation_runs.qa_json is
  '생성 후 결정론 QA 결과(하드게이트 실패·경고·실측 제품 비중/CTA). QA 없이 끝난 run 은 null.';

create index if not exists content_generation_runs_item_plan_idx
  on content_generation_runs (content_item_id, started_at desc)
  where plan_json is not null and status = 'succeeded';
