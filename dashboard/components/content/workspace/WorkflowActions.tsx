"use client";

import { CheckCircle2, FileCheck2, FilePenLine, Loader2, RotateCcw, Send } from "lucide-react";
import type { ContentStatus, ContentViewItem } from "@/lib/content/contracts";
import { formatApproveDeadline } from "./helpers";
import type { PublicationTargetCapability } from "./types";

export function CustomerApproveBar({
  busy,
  onApprove,
  autoApproveAt,
}: {
  busy: string | null;
  onApprove: () => void;
  autoApproveAt: string | null;
}) {
  return (
    <div className="border-t border-ink-100 bg-ink-50/60 px-5 py-4 sm:px-6">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-ink-600">
          {autoApproveAt ? (
            <>
              이견이 없으면{" "}
              <span className="font-semibold text-ink-800">
                {formatApproveDeadline(autoApproveAt)}
              </span>
              에 자동 승인되어 발행이 진행됩니다. 먼저 확인하셨다면 지금
              승인하실 수 있고, 수정이 필요하면 담당 매니저에게 알려주세요.
            </>
          ) : (
            <>
              확인하셨다면 승인해 주세요 — 승인 후 담당 매니저가 발행을
              진행합니다. 수정이 필요하면 담당 매니저에게 알려주세요.
            </>
          )}
        </p>
        <button
          type="button"
          onClick={onApprove}
          disabled={busy !== null}
          className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-accent px-4 text-xs font-semibold text-white transition hover:bg-teal-600 disabled:opacity-40"
        >
          <CheckCircle2 className="h-4 w-4" />
          {busy === "approve" ? "승인 처리 중…" : "지금 승인"}
        </button>
      </div>
    </div>
  );
}

export function WorkflowActions({
  item,
  dirty,
  busy,
  onStatus,
  publicationTargets,
  onPublish,
}: {
  item: ContentViewItem;
  dirty: boolean;
  busy: string | null;
  onStatus: (status: ContentStatus) => void;
  publicationTargets: PublicationTargetCapability[];
  onPublish: (targetId: string) => void;
}) {
  const actions: Array<{ status: ContentStatus; label: string; primary?: boolean; icon: typeof Send }> = [];
  if (item.status === "requested") actions.push({ status: "drafting", label: "작성 시작", primary: true, icon: FilePenLine });
  if (item.status === "drafting") actions.push({ status: "review", label: "검수 요청", primary: true, icon: Send });
  if (item.status === "review") {
    actions.push({ status: "drafting", label: "수정으로 돌리기", icon: RotateCcw });
    actions.push({ status: "approved", label: "승인", primary: true, icon: CheckCircle2 });
  }
  if (item.status === "approved") {
    actions.push({ status: "drafting", label: "수정으로 돌리기", icon: RotateCcw });
    actions.push({ status: "published", label: "발행 완료 처리", primary: true, icon: FileCheck2 });
  }
  if (item.status === "cancelled") actions.push({ status: "requested", label: "작업 재개", primary: true, icon: RotateCcw });
  const cancellable = !["published", "cancelled"].includes(item.status);
  const bodyReady = Boolean(item.body_markdown.trim());
  const publishUrlReady = Boolean(item.published_url);
  const readyPublicationTargets = publicationTargets.filter(
    (target) => target.ready,
  );
  const readinessMessage =
    item.batch_month
      ? "월간 글은 취소만 할 수 있습니다."
      : item.status === "drafting" && !bodyReady
      ? "본문을 저장하면 검수를 요청할 수 있습니다."
      : item.status === "approved" && readyPublicationTargets.length > 0
        ? "발행 PR을 만든 뒤 실제 배포 URL을 확인해 발행 완료로 전환합니다."
      : item.status === "approved" && !publishUrlReady
        ? "편집 탭에서 실제 발행 URL을 먼저 저장해 주세요."
        : null;

  if (item.batch_month) actions.length = 0; // 월간 글은 취소만 한다
  if (actions.length === 0 && !cancellable) return null;
  return (
    <div className="flex flex-col gap-3 border-t border-ink-100 bg-ink-50/70 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
      <div>
        <div className="text-xs font-semibold text-ink-700">다음 작업</div>
        <p className="mt-0.5 text-[11px] text-ink-500">
          {dirty
            ? "먼저 변경 내용을 저장해야 상태를 변경할 수 있습니다."
            : readinessMessage ?? "상태 변경은 모든 검수 화면에 바로 반영됩니다."}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {cancellable ? (
          <button
            type="button"
            onClick={() => onStatus("cancelled")}
            disabled={dirty || busy !== null}
            className="h-9 rounded-lg px-3 text-xs font-medium text-ink-500 transition hover:bg-ink-100 hover:text-ink-700 disabled:opacity-40"
          >
            작업 취소
          </button>
        ) : null}
        {actions.map((action) => {
          const Icon = action.icon;
          const loading = busy === `status:${action.status}`;
          const readinessBlocked =
            (["review", "approved"].includes(action.status) && !bodyReady) ||
            (action.status === "published" && (!bodyReady || !publishUrlReady));
          return (
            <button
              key={action.status}
              type="button"
              onClick={() => onStatus(action.status)}
              disabled={dirty || busy !== null || readinessBlocked}
              className={`inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition disabled:opacity-40 ${
                action.primary
                  ? "bg-ink-900 text-white hover:bg-ink-800"
                  : "bg-white text-ink-700 shadow-sm hover:bg-ink-100"
              }`}
            >
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}
              {action.label}
            </button>
          );
        })}
        {item.status === "approved"
          ? readyPublicationTargets.map((target) => {
              const loading = busy === `publish:${target.id}`;
              return (
                <button
                  key={target.id}
                  type="button"
                  onClick={() => onPublish(target.id)}
                  disabled={dirty || busy !== null || !bodyReady}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-violet-700 px-3 text-xs font-semibold text-white transition hover:bg-violet-800 disabled:opacity-40"
                >
                  {loading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {target.display_name} 발행 PR
                </button>
              );
            })
          : null}
      </div>
    </div>
  );
}
