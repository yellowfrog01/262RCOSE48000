-- 가입 시 이용약관·개인정보 처리방침 필수 동의 기록 (2026-11-08).
-- 동의한 문서 버전(시행일)과 시각을 계정에 남긴다. 버전 원문은 dashboard/lib/legal/documents.ts.
-- 기존 계정(동의 전 가입)은 null 로 남는다.
--
-- 적용: Supabase SQL Editor 에서 실행. Vercel 배포 **전에** 적용해야 한다
-- (새 가입 코드는 이 컬럼에 쓰므로, 컬럼이 없으면 가입이 500 으로 실패한다).

alter table accounts add column if not exists terms_version     text;
alter table accounts add column if not exists terms_agreed_at   timestamptz;
alter table accounts add column if not exists privacy_version   text;
alter table accounts add column if not exists privacy_agreed_at timestamptz;
