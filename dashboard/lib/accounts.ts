// 계정(accounts) 조회 — Node 전용 (Supabase service client). middleware 에서 import 금지.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseEnabled, getServiceClient } from "./supabase";

/** PostgREST ilike 와일드카드(% _ \\)를 이스케이프해 이메일을 정확 일치(대소문자 무시)로 비교한다. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface Account {
  id: string;
  email: string;
  password_hash: string;
  brand_slug: string | null;
  is_admin: boolean;
  allowed_brands: string[];
}

export async function findAccountByEmail(
  email: string,
  client?: SupabaseClient,
): Promise<Account | null> {
  const clean = email.trim().toLowerCase();
  if (!clean || (!client && !supabaseEnabled())) return null;
  const db = client ?? getServiceClient();
  const { data, error } = await db
    .from("accounts")
    .select("id, email, password_hash, brand_slug, is_admin")
    .ilike("email", escapeLike(clean))
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const accountId = String(data.id);
  let allowedBrands: string[] = [];
  const { data: accessData, error: accessError } = await db
    .from("account_brand_access")
    .select("brand_slug")
    .eq("account_id", accountId);
  // An access lookup failure must not turn a restricted admin into an
  // unrestricted admin. Treat the account as unavailable until the grants
  // table can be read successfully.
  if (accessError) {
    console.error("[accounts] account_brand_access 조회 실패:", accessError.message);
    return null;
  }
  if (accessData) {
    allowedBrands = Array.from(
      new Set(
        accessData
          .map((row) => String(row.brand_slug ?? "").trim())
          .filter(Boolean),
      ),
    ).sort();
  }
  return {
    id: accountId,
    email: String(data.email),
    password_hash: String(data.password_hash),
    brand_slug: data.brand_slug == null ? null : String(data.brand_slug),
    is_admin: Boolean(data.is_admin),
    allowed_brands: allowedBrands,
  };
}
