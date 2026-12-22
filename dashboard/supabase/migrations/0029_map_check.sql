-- 지도 정보 일치 점검 마지막 시각 (2026-11-16).
-- ops/tick.py maybe_map_check 가 네이버·카카오·구글 지도의 상호·주소·전화를 병원 정보와 대조한 뒤,
-- 한 플랫폼이라도 실제로 확인했을 때(ok·not_found·ambiguous) 이 시각을 찍는다. 같은 KST 달에는 다시 돌지 않는다.
-- spend_ledger.stage 에는 제약이 없어 'map_check'(구글 Places 비용)를 그대로 쓴다 — 손대지 않는다.
-- 새 표·함수 없음(권한 변경 없음).
--
-- 적용: Supabase SQL Editor 에서 실행. 여러 번 실행해도 결과가 같다.
-- 배포 순서: 상관없다. 이 열이 없으면 일꾼은 지도 점검 단계만 조용히 건너뛴다(지도 키가 없으면 원래 돌지 않는다).

begin;

alter table public.brand_ops
  add column if not exists last_map_check_at timestamptz;

comment on column public.brand_ops.last_map_check_at is
  '지도 정보 점검(map_audit)을 마지막으로 마친 시각. ops/tick.py maybe_map_check 가 찍는다.';

commit;
