/**
 * 이번 달 글 상태의 저장소 읽기(서버 전용). 판정 규칙은 content-status.ts.
 * 읽지 못하면 null — 화면은 상태를 지어내지 않고 기존 문구로 물러난다.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { ContentStorageUnavailableError, listContentItems } from "../content";
import { isContentVisibleToCustomer } from "../content/contracts";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { judgeContentStatus, type ClinicContentStatus } from "./content-status";

type Client = Pick<SupabaseClient, "from">;

function kstMonth(now: Date): string {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 7);
}

export async function loadClinicContentStatus(
  brand: string,
  client?: Client,
  now = new Date(),
): Promise<ClinicContentStatus | null> {
  const db = client ?? (supabaseEnabled() ? getServiceClient() : null);
  if (!db) return null;
  try {
    const month = kstMonth(now);
    const [list, request, ops] = await Promise.all([
      listContentItems(brand, db),
      db
        .from("ops_requests")
        .select("status,payload")
        .eq("brand_slug", brand)
        .eq("kind", "generate_content")
        .order("created_at", { ascending: false })
        .limit(1),
      db.from("brand_ops").select("content_hold_reason").eq("brand_slug", brand).limit(1),
    ]);
    if (!list.availability) return null;
    if (request.error) throw request.error;
    // brand_ops 가 없거나 열이 없으면(마이그레이션 전) 보류 사유 없이 판정한다.
    const holdReason = ops.error ? null : (((ops.data as { content_hold_reason?: string | null }[] | null)?.[0]?.content_hold_reason) ?? null);
    // 지난 달 요청은 이번 달 상태가 아니다.
    const latest = (request.data as { status?: string; payload?: { month?: string } | null }[] | null)?.[0];
    const requestStatus = latest && (latest.payload?.month ?? month) === month ? (latest.status ?? null) : null;
    const batch = list.items.filter((item) => item.batch_month === month);
    return judgeContentStatus({
      batchItems: batch,
      visibleCount: batch.filter(isContentVisibleToCustomer).length,
      requestStatus,
      holdReason,
    });
  } catch (error) {
    if (!(error instanceof ContentStorageUnavailableError)) console.error("[clinic-content-status] unavailable", error);
    return null;
  }
}
