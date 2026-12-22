import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  scopeContentVersionedQuery,
  type ContentApprovalView,
  type ContentItem,
} from "./contracts";

export type { ContentApprovalView } from "./contracts";

/**
 * 검수 정책: 사실확인은 팩트북(온보딩 1회 확인)이 담당하고, review 콘텐츠는
 * IMPLICIT_APPROVAL_HOURS 동안 이견이 없으면 암묵 승인으로 자동 전환된다
 * (콘텐츠 페이지 로드 시 지연 실행). 고객의 승인 버튼은 필수 관문이 아니라
 * "먼저 승인하고 싶을 때" 쓰는 수단이며, 누르면 explicit 으로 기록이 남는다.
 *
 * 0017 마이그레이션(approval_mode 컬럼) 미적용 환경에서는 자동 전환 없이
 * 버튼 승인만 동작하는 모드로 조용히 강등된다.
 */

export const IMPLICIT_APPROVAL_HOURS = 48;

/**
 * 옛 검수 흐름(고객 승인 버튼·48시간 암묵 승인)에 태울 수 있는 글인가.
 * 월간 일괄 생성 글(batch_month)은 이 흐름을 쓰지 않는다 — 병원이 내용 확인 기록(content_confirmations)으로
 * 책임을 지고, 상태는 운영 쪽이 정한다. 암묵 승인으로 넘어가 버리면 "확인하지 않았는데 승인됨"이 된다.
 */
export function usesLegacyApproval(item: Pick<ContentItem, "batch_month">): boolean {
  return !item.batch_month;
}

export const APPROVAL_UNAVAILABLE: ContentApprovalView = {
  available: false,
  autoApproveAtByItem: {},
};

type SupabaseError = { code?: string; message?: string };

function isMissingApprovalColumn(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42703" ||
    candidate?.code === "PGRST204" ||
    message.includes("approval_mode") ||
    message.includes("customer_approved_at")
  );
}

async function approvalColumnsAvailable(brand: string): Promise<boolean> {
  const { error } = await getServiceClient()
    .from("content_items")
    .select("approval_mode")
    .eq("brand_slug", brand)
    .limit(1);
  if (!error) return true;
  if (!isMissingApprovalColumn(error)) {
    console.error("[content-approval] availability probe failed", error);
  }
  return false;
}

function autoApproveDeadline(reviewEnteredAt: string): Date {
  return new Date(
    new Date(reviewEnteredAt).getTime() + IMPLICIT_APPROVAL_HOURS * 3_600_000,
  );
}

/**
 * review 진입 시점 프록시: review 상태에서는 본문 수정이 잠기므로
 * (assertContentMutationAllowed) updated_at 이 곧 review 전환 시점이다.
 */
async function autoApproveOne(item: ContentItem): Promise<boolean> {
  const { data, error } = await getServiceClient()
    .from("content_items")
    .update({
      status: "approved",
      approval_mode: "implicit",
      version: item.version + 1,
      last_change_source: "manual",
    })
    .eq("brand_slug", item.brand_slug)
    .eq("id", item.id)
    .eq("version", item.version)
    .eq("status", "review")
    .select("id")
    .maybeSingle();
  if (error) {
    if (!isMissingApprovalColumn(error)) {
      console.error("[content-approval] implicit approve failed", {
        id: item.id,
        error,
      });
    }
    return false;
  }
  return Boolean(data);
}

/**
 * 암묵 승인 스윕 + 화면용 승인 상태 계산. items 는 스윕 결과가 반영되도록
 * 제자리에서 갱신된다 (승인된 아이템은 status/version 이 바뀐다).
 */
export async function applyApprovalPolicy(
  brand: string,
  items: ContentItem[],
): Promise<ContentApprovalView> {
  if (!supabaseEnabled()) return APPROVAL_UNAVAILABLE;
  if (!items.some((item) => item.status === "review" && usesLegacyApproval(item))) {
    return { available: true, autoApproveAtByItem: {} };
  }
  if (!(await approvalColumnsAvailable(brand))) return APPROVAL_UNAVAILABLE;

  const autoApproveAtByItem: Record<string, string> = {};
  const now = Date.now();
  for (const item of items) {
    if (item.status !== "review" || !usesLegacyApproval(item)) continue;
    const deadline = autoApproveDeadline(item.updated_at);
    if (deadline.getTime() <= now) {
      if (await autoApproveOne(item)) {
        item.status = "approved";
        item.version += 1;
      }
    } else {
      autoApproveAtByItem[item.id] = deadline.toISOString();
    }
  }

  return { available: true, autoApproveAtByItem };
}

/**
 * 고객 명시 승인 기록 — 컬럼 미적용 환경에서는 조용히 건너뛴다.
 * content_items 는 수정마다 version 을 정확히 1 올려야 하므로(DB 트리거) 현재 version 을 받아 함께 올린다.
 * 예전에는 version 없이 써서 트리거에 막혀 기록이 한 번도 남지 않았다.
 */
export async function markCustomerApproved(
  brand: string,
  id: string,
  currentVersion: number,
  client: Pick<SupabaseClient, "from"> | null = supabaseEnabled() ? getServiceClient() : null,
): Promise<void> {
  if (!client) return;
  const { error } = await scopeContentVersionedQuery(
    client.from("content_items").update({
      customer_approved_at: new Date().toISOString(),
      approval_mode: "explicit",
      version: currentVersion + 1,
    }),
    brand,
    id,
    currentVersion,
  );
  if (error && !isMissingApprovalColumn(error)) {
    console.error("[content-approval] explicit mark failed", { id, error });
  }
}
