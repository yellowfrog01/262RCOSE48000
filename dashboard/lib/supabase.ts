// Supabase 서버 전용 클라이언트.
// 단일 Basic Auth(middleware.ts)로 대시보드 전체를 게이트하므로 service role key 사용.
// RLS/계정분리는 도입하지 않음 — 이 모듈은 server component / route / scripts 에서만 import.
// (클라이언트 번들 유입 금지: "use client" 파일에서 직접 import 하지 말 것.)
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// 두 env 가 모두 있을 때만 Supabase 모드. 없으면 호출부가 파일 폴백으로 동작.
export function supabaseEnabled(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

let cached: SupabaseClient | null = null;

export function getServiceClient(): SupabaseClient {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Supabase env 미설정 (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
  }
  if (cached) return cached;
  // 방어적 정규화: 끝 슬래시·실수로 붙인 /rest/v1 경로 제거 (supabase-js 가 자동 부착).
  const baseUrl = url.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  cached = createClient(baseUrl, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}
