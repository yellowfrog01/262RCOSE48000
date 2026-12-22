/**
 * 병원 정보 변경 요청 — 고객은 메모를 남기고 운영자가 보드에서 처리한 뒤 닫는다.
 * 일꾼이 집어 가지 않는다. 운영자 알림은 tick 이 요청마다 한 번 보낸다(ops/tick.py alert_info_change_requests).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import type { Session } from "../auth";

import {
  INFO_CHANGE_KIND,
  INFO_CHANGE_MAX_OPEN,
  INFO_CHANGE_NOTE_MAX,
  type OpenInfoChangeRequest,
} from "./info-change-contracts";

export * from "./info-change-contracts";

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function loadOpenInfoChangeRequests(
  brand: string,
  db: Pick<SupabaseClient, "from">,
): Promise<OpenInfoChangeRequest[]> {
  const { data, error } = await db
    .from("ops_requests")
    .select("id, note, created_at")
    .eq("brand_slug", brand)
    .eq("kind", INFO_CHANGE_KIND)
    .eq("status", "pending");
  if (error) throw new Error(`ops_requests 읽기 실패: ${error.message}`);
  return ((data ?? []) as { id: string; note: string | null; created_at: string }[]).map((row) => ({
    id: String(row.id),
    note: String(row.note ?? ""),
    createdAt: String(row.created_at),
  }));
}

export async function handleInfoChangeRequest(
  req: Request,
  brand: string,
  deps: { db: SupabaseClient; session: Pick<Session, "sub"> },
): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail("요청을 읽지 못했습니다. 다시 시도해 주세요.", 400);
  }
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as { note?: unknown }).note : undefined;
  const note = typeof raw === "string" ? raw.trim() : "";
  if (!note) return fail("바꿀 내용을 적어 주세요.", 400);
  if (note.length > INFO_CHANGE_NOTE_MAX) return fail(`내용은 ${INFO_CHANGE_NOTE_MAX}자 안으로 적어 주세요.`, 400);

  try {
    const open = await loadOpenInfoChangeRequests(brand, deps.db);
    if (open.length >= INFO_CHANGE_MAX_OPEN) {
      return fail("처리 중인 요청이 많습니다. 먼저 보내신 요청이 끝난 뒤 다시 보내 주세요.", 429);
    }
    const { error } = await deps.db.from("ops_requests").insert({
      brand_slug: brand,
      kind: INFO_CHANGE_KIND,
      status: "pending",
      payload: {},
      note,
      requested_by: deps.session.sub,
    });
    if (error) throw new Error(error.message);
  } catch (error) {
    console.error("[info-change] 저장 실패", error instanceof Error ? error.message : error);
    return fail("요청을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", 503);
  }
  return NextResponse.json({ ok: true });
}
