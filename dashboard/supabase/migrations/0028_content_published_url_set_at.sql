-- 글의 게시 주소가 들어간 시각 기록 (2026-11-16).
-- 병원 화면의 "게시 후 변화"(글이 겨냥한 질문의 게시 전·후 측정 언급 횟수)가 이 시각을 기준으로 회차를 나눈다.
-- 월간 글은 published 상태가 되지 않으므로 updated_at·상태 전이로는 게시 시각을 알 수 없다.
--
-- 규칙(트리거가 모든 쓰기 경로에 같게 적용한다. 호출자가 이 열에 쓴 값은 무시된다):
--   published_url null → 값      : now()
--   published_url 값 → null      : null
--   published_url 값 → 다른 값   : 기존 시각 유지(주소 정정)
--   insert 때 published_url 있음 : now()
--
-- 과거 글 채우기(멱등): 주소가 있고 시각이 비어 있는 글은 content_item_versions 에서
-- "현재까지 이어지는 주소 있는 구간의 첫 버전" created_at 으로, 기록이 없으면 updated_at 으로 채운다.
-- 공개 시각(visible_at)은 쓰지 않는다 — 게시보다 이르므로 게시 전 측정을 '게시 후'로 셀 수 있다.
-- 채우는 동안에는 content_items 의 사용자 트리거(판 올림 검사·updated_at 갱신·버전 기록 등)를 잠시 끈다.
-- 그래야 updated_at·version 이 바뀌지 않는다(운영자 화면 귀속은 updated_at 을 기준으로 쓴다).
--
-- 적용: Supabase SQL Editor 에서 이 파일 전체를 한 번에 실행한다(begin/commit 으로 묶여 있다).
--       여러 번 실행해도 결과가 같다. content_items 소유자(postgres)로 실행해야 한다(트리거 끄기에 필요).
-- 배포 순서: 상관없다. 코드는 이 열을 따로 읽고, 없으면 "게시 후 변화" 표시만 숨긴다.
--           적용 후 다음 화면 요청부터 표시된다.

begin;

alter table public.content_items
  add column if not exists published_url_set_at timestamptz;

comment on column public.content_items.published_url_set_at is
  '게시 주소가 처음 들어간 시각(주소 정정 시 유지, 지우면 null). 트리거 content_items_track_published_url_set_at 이 관리한다.';

create or replace function public.track_content_published_url_set_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.published_url is null then
    new.published_url_set_at := null;
  elsif tg_op = 'INSERT' or old.published_url is null then
    new.published_url_set_at := now();
  else
    new.published_url_set_at := old.published_url_set_at;
  end if;
  return new;
end
$$;

revoke all on function public.track_content_published_url_set_at() from public, anon, authenticated;
grant execute on function public.track_content_published_url_set_at() to service_role;

-- 과거 글 채우기. 트리거를 끈 채로 한다(위 설명).
alter table public.content_items disable trigger user;

update public.content_items c
   set published_url_set_at = coalesce(
         (
           select v.created_at
             from public.content_item_versions v
            where v.content_item_id = c.id
              and v.content_version <= c.version
              and v.published_url is not null
              and v.content_version > coalesce(
                    (
                      select max(n.content_version)
                        from public.content_item_versions n
                       where n.content_item_id = c.id
                         and n.content_version <= c.version
                         and n.published_url is null
                    ),
                    -2147483648
                  )
            order by v.content_version asc
            limit 1
         ),
         c.updated_at
       )
 where c.published_url is not null
   and c.published_url_set_at is null;

alter table public.content_items enable trigger user;

drop trigger if exists content_items_track_published_url_set_at on public.content_items;
create trigger content_items_track_published_url_set_at
  before insert or update on public.content_items
  for each row execute function public.track_content_published_url_set_at();

commit;
