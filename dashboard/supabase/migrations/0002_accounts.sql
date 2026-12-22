-- 고객별 계정 + 본인 브랜드만 접근 (멀티테넌시).
-- 전체 단일 Basic Auth → 계정 로그인(세션 쿠키)으로 전환.
-- 관리자가 scripts/create-account.ts 로 계정 발급. 비번은 bcrypt 해시로만 저장.
--
-- 적용: Supabase 프로젝트의 SQL Editor 에 붙여넣어 실행.
-- 인증은 대시보드 세션 쿠키 + service role key 로 게이트하므로 RLS 미사용.
-- (password_hash 는 절대 클라이언트로 전송하지 않음 — service client 서버 전용.)

create extension if not exists pgcrypto;

create table if not exists accounts (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  password_hash text not null,           -- bcrypt
  brand_slug    text,                     -- 1계정=1브랜드 (admin 은 null 허용)
  is_admin      boolean not null default false,
  created_at    timestamptz not null default now()
);

-- 이메일 로그인 ID 는 소문자 기준 unique
create unique index if not exists accounts_email_uniq on accounts (lower(email));
