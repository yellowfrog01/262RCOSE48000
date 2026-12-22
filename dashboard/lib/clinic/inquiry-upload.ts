/**
 * 마스킹된 문의 글 접수 — 라우트의 실제 처리(시험 가능하게 분리).
 *
 * 받는 것은 { masked: string[], consent: true, consentVersion } 뿐이다. 서버에서도 패턴 마스킹을 한 번 더
 * 걸고(방어), 행 수·글자 수·본문 크기를 제한한다. 글 내용은 로그·오류·ops_requests 어디에도 넣지 않는다.
 * 처리(요약)는 일꾼이 한다: ops_requests(kind=process_inquiries)에는 upload id 만 담는다.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { Session } from "../auth";
import type { OnboardingStatus } from "../onboarding/contracts";
import { inquiryUploadOpen } from "./info-summary";
import { INQUIRY_CONSENT_VERSION, MAX_ROWS, MAX_ROW_CHARS, maskPatterns } from "./inquiry-mask";

export const MAX_BODY_BYTES = 3 * 1024 * 1024;

const BodySchema = z
  .object({
    masked: z.array(z.string()),
    consent: z.unknown(),
    consentVersion: z.string().max(64).optional(),
  })
  .strict();

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export const EXPIRY_MS = 24 * 60 * 60 * 1000;

/**
 * 24시간 지난 글을 지운다. 맥미니(tick)가 꺼져 있어도 보관 기한이 지켜지게 POST 마다(그 병원) 그리고 10분 cron 이(전체) 부른다.
 * 대기·처리 중이던 건은 실패(expired)로 닫고, 그 밖의 건도 남은 글만 비운다.
 */
export async function purgeExpiredUploads(db: SupabaseClient, brand: string | null, now = new Date()): Promise<boolean> {
  const cutoff = new Date(now.getTime() - EXPIRY_MS).toISOString();
  const closed = { status: "failed", error: "expired", masked_rows: null, processed_at: now.toISOString() };
  const scoped = <T extends { eq: (column: string, value: string) => T }>(query: T) => (brand ? query.eq("brand_slug", brand) : query);
  for (const status of ["pending", "processing"]) {
    const { error } = await scoped(db.from("inquiry_uploads").update(closed)).eq("status", status).lt("created_at", cutoff);
    if (error) return false;
  }
  const { error } = await scoped(db.from("inquiry_uploads").update({ masked_rows: null })).lt("created_at", cutoff);
  return !error;
}

/** 문의 데이터를 끌 때: 아직 처리되지 않은 글을 그 자리에서 지운다. 다음 점검을 기다리지 않는다. */
export async function wipeUnprocessedUploads(db: SupabaseClient, brand: string, now = new Date()): Promise<string | null> {
  const closed = { status: "failed", error: "inquiry_disabled", masked_rows: null, processed_at: now.toISOString() };
  for (const status of ["pending", "processing"]) {
    const { error } = await db.from("inquiry_uploads").update(closed).eq("brand_slug", brand).eq("status", status);
    if (error) return error.message;
  }
  return null;
}

export async function inquiryEnabled(db: SupabaseClient, brand: string): Promise<boolean> {
  const { data, error } = await db
    .from("brand_ops")
    .select("inquiry_enabled")
    .eq("brand_slug", brand)
    .maybeSingle();
  if (error || !data) return false;
  return (data as { inquiry_enabled?: unknown }).inquiry_enabled === true;
}

export interface InquiryUploadDeps {
  db: SupabaseClient;
  session: Pick<Session, "sub">;
}

export async function handleInquiryStatus(brand: string, deps: Pick<InquiryUploadDeps, "db">) {
  return NextResponse.json({ enabled: await inquiryEnabled(deps.db, brand) });
}

export async function handleInquiryUpload(
  req: Request,
  brand: string,
  deps: InquiryUploadDeps,
): Promise<NextResponse> {
  const { db, session } = deps;
  if (!(await inquiryEnabled(db, brand))) return fail("inquiry_disabled", 403);

  // 질문을 잠근 뒤에는 받지 않는다(행이 없는 기존 브랜드는 잠글 질문 단계가 없다).
  const onboarding = await db
    .from("brand_onboarding")
    .select("status, prompts_locked_at")
    .eq("brand_slug", brand)
    .maybeSingle();
  if (onboarding.error) return fail("storage_unavailable", 503);
  const state = onboarding.data as { status: OnboardingStatus; prompts_locked_at: string | null } | null;
  if (state && !inquiryUploadOpen(state)) return fail("questions_locked", 409);

  const declared = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return fail("body_too_large", 413);
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return fail("invalid_json", 400);
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return fail("body_too_large", 413);

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail("invalid_json", 400);
  }
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) return fail("invalid_request", 400); // 이슈 목록에는 값이 섞일 수 있어 돌려주지 않는다
  if (parsed.data.consent !== true) return fail("consent_required", 400);
  if (parsed.data.consentVersion !== INQUIRY_CONSENT_VERSION) return fail("consent_version_mismatch", 400);

  const { masked } = parsed.data;
  if (masked.length > MAX_ROWS) return fail("too_many_rows", 413);
  if (masked.some((row) => row.length > MAX_ROW_CHARS)) return fail("row_too_long", 413);

  const rows = masked.map((row) => maskPatterns(row).text.trim()).filter(Boolean);
  if (rows.length === 0) return fail("no_rows", 400);

  // 보관 기한이 지난 글은 일꾼과 상관없이 여기서도 지운다. 지우지 못하면 새 글을 받지 않는다.
  if (!(await purgeExpiredUploads(db, brand))) return fail("storage_unavailable", 503);

  // 한 병원에 처리 대기·처리 중인 건은 하나만(0024 의 부분 유일 인덱스가 경쟁까지 막는다).
  const { data: busy, error: busyError } = await db
    .from("inquiry_uploads")
    .select("id")
    .eq("brand_slug", brand)
    .eq("status", "pending")
    .limit(1);
  const { data: busy2, error: busyError2 } = await db
    .from("inquiry_uploads")
    .select("id")
    .eq("brand_slug", brand)
    .eq("status", "processing")
    .limit(1);
  if (busyError || busyError2) return fail("storage_unavailable", 503);
  if ((Array.isArray(busy) && busy.length > 0) || (Array.isArray(busy2) && busy2.length > 0)) {
    return fail("upload_in_progress", 409);
  }

  const { data: inserted, error: insertError } = await db
    .from("inquiry_uploads")
    .insert({
      brand_slug: brand,
      consented_by: session.sub,
      consented_at: new Date().toISOString(),
      consent_text_version: INQUIRY_CONSENT_VERSION,
      row_count: rows.length,
      masked_rows: rows,
      status: "pending",
    })
    .select("id")
    .single();
  const uploadId = (inserted as { id?: string } | null)?.id;
  if ((insertError as { code?: string } | null)?.code === "23505") return fail("upload_in_progress", 409);
  if (insertError || !uploadId) {
    console.error("[inquiries] 저장 실패", (insertError as { code?: string } | null)?.code ?? "no_id");
    return fail("storage_unavailable", 503);
  }

  const { error: requestError } = await db.from("ops_requests").insert({
    brand_slug: brand,
    kind: "process_inquiries",
    status: "pending",
    payload: { upload_id: uploadId },
    requested_by: session.sub,
  });
  if (requestError) {
    console.error("[inquiries] 요청 등록 실패", (requestError as { code?: string }).code ?? "unknown");
    // 글이 남지 않게 되돌린다. 되돌리기마저 실패하면 tick 의 24시간 정리가 지운다.
    await Promise.resolve(db.from("inquiry_uploads").delete().eq("id", uploadId)).catch(() => undefined);
    return fail("storage_unavailable", 500);
  }
  return NextResponse.json({ ok: true, uploadId, rowCount: rows.length }, { status: 202 });
}
