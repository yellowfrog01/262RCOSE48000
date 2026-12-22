"use client";

import { useMemo, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  BookOpenCheck,
  Loader2,
  Save,
} from "lucide-react";
import { Card } from "@/components/primitives/Card";
import {
  FACTBOOK_SECTIONS,
  factbookNeedsConfirmation,
  type FactbookPayload,
  type FactbookView,
} from "@/lib/brands/factbook-contracts";
import type { FactbookState } from "@/lib/brands/factbook";
import { koFullDate } from "@/lib/format-ko";

type SectionDraft = Record<keyof FactbookPayload, string>;

function toDraft(payload: FactbookPayload): SectionDraft {
  return Object.fromEntries(
    FACTBOOK_SECTIONS.map((section) => [
      section.key,
      payload[section.key].join("\n"),
    ]),
  ) as SectionDraft;
}

function toPayload(draft: SectionDraft): FactbookPayload {
  return Object.fromEntries(
    FACTBOOK_SECTIONS.map((section) => [
      section.key,
      draft[section.key]
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 50),
    ]),
  ) as FactbookPayload;
}

function formatDate(value: string | null): string {
  if (!value) return "";
  return koFullDate(value);
}

export function FactbookEditor({
  brand,
  brandName,
  initialState,
  isAdmin,
}: {
  brand: string;
  brandName: string;
  initialState: FactbookState;
  isAdmin: boolean;
}) {
  const [factbook, setFactbook] = useState<FactbookView>(initialState.factbook);
  const [draft, setDraft] = useState<SectionDraft>(
    toDraft(initialState.factbook.payload),
  );
  const [busy, setBusy] = useState<"save" | "confirm" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const available = initialState.availability;
  const dirty = useMemo(
    () =>
      JSON.stringify(toPayload(draft)) !== JSON.stringify(factbook.payload),
    [draft, factbook.payload],
  );
  const needsConfirmation = factbookNeedsConfirmation(factbook) || dirty;

  async function request(path: string, method: string, body: unknown) {
    const response = await fetch(
      `/api/brands/${encodeURIComponent(brand)}${path}`,
      {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const payload = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      factbook?: FactbookView;
      error?: string;
    };
    if (!response.ok || !payload.factbook) {
      throw new Error(payload.error || "factbook_request_failed");
    }
    return payload.factbook;
  }

  function errorText(code: string | undefined): string {
    switch (code) {
      case "factbook_version_conflict":
        return "다른 곳에서 팩트북이 수정되었습니다. 새로고침 후 다시 시도해 주세요.";
      case "factbook_storage_unavailable":
        return "팩트북 저장소가 아직 준비되지 않았습니다.";
      default:
        return "저장하지 못했습니다. 잠시 후 다시 시도해 주세요.";
    }
  }

  async function save() {
    setBusy("save");
    setError(null);
    try {
      const next = await request("/factbook", "PUT", {
        version: factbook.version,
        payload: toPayload(draft),
      });
      setFactbook(next);
      setDraft(toDraft(next.payload));
      setNotice("팩트북을 저장했습니다. 내용을 확인하셨다면 하단에서 확인 도장을 눌러주세요.");
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    setBusy("confirm");
    setError(null);
    try {
      const next = await request("/factbook/confirm", "POST", {
        version: factbook.version,
      });
      setFactbook(next);
      setNotice("확인되었습니다. 이제 이 사실들만 콘텐츠에 사용됩니다.");
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : undefined));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6 pb-12">
      <header>
        <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-accent">
          <BookOpenCheck className="h-3.5 w-3.5" /> Brand Factbook
        </div>
        <h2 className="text-2xl font-semibold tracking-tight text-ink-900 dark:text-ink-50">
          브랜드 팩트북
        </h2>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-ink-500">
          {brandName}의 콘텐츠에 쓸 수 있는 사실의 정본입니다. 여기에 적힌
          명칭·수치·표현만 콘텐츠에 사용되므로, 한 번 확인해 두시면 발행마다
          따로 검수하실 필요가 없습니다.
        </p>
      </header>

      {!available ? (
        <Card className="border border-amber-200 bg-amber-50/70 text-sm text-amber-800">
          팩트북 저장소가 아직 준비되지 않았습니다.
          {isAdmin ? " (0017 마이그레이션 적용 필요)" : " 담당 매니저에게 문의해 주세요."}
        </Card>
      ) : needsConfirmation ? (
        <Card className="flex items-start gap-3 border border-amber-200 bg-amber-50/70">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div className="text-sm leading-relaxed text-amber-800">
            <span className="font-semibold">확인이 필요합니다.</span>{" "}
            {dirty
              ? "수정한 내용을 저장한 뒤, 사실과 일치하는지 확인해 주세요."
              : factbook.confirmed_at
                ? "확인 이후 내용이 변경되었습니다. 바뀐 내용을 검토하고 다시 확인해 주세요."
                : "내용을 검토하시고 하단의 확인 버튼을 눌러주세요."}
          </div>
        </Card>
      ) : (
        <Card className="flex items-start gap-3 border border-teal-200 bg-teal-50/60">
          <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0 text-teal-600" />
          <div className="text-sm leading-relaxed text-teal-800">
            <span className="font-semibold">
              v{factbook.confirmed_version} · {formatDate(factbook.confirmed_at)} 확인 완료.
            </span>{" "}
            콘텐츠는 이 팩트북 안의 사실만 사용합니다. 내용이 바뀌면 다시 확인을 요청드립니다.
          </div>
        </Card>
      )}

      {notice ? (
        <div className="rounded-xl bg-teal-50 px-4 py-2.5 text-xs font-medium text-teal-700">
          {notice}
        </div>
      ) : null}
      {error ? (
        <div className="rounded-xl bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-700">
          {error}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {FACTBOOK_SECTIONS.map((section) => (
          <Card key={section.key} className="border border-hairline">
            <div className="text-sm font-semibold text-ink-800 dark:text-ink-100">
              {section.label}
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-500">
              {section.hint} 한 줄에 하나씩 적어주세요.
            </p>
            <textarea
              className="mt-3 min-h-[120px] w-full resize-y rounded-xl bg-ink-50 px-3.5 py-3 text-[13px] leading-6 text-ink-800 outline-none ring-accent/20 transition placeholder:text-ink-300 focus:bg-white focus:ring-2 disabled:opacity-60"
              value={draft[section.key]}
              disabled={!available || busy !== null}
              placeholder={section.placeholder}
              onChange={(event) => {
                setDraft((current) => ({
                  ...current,
                  [section.key]: event.target.value,
                }));
                setNotice(null);
              }}
            />
          </Card>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={save}
          disabled={!available || !dirty || busy !== null}
          className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-ink-900 px-4 text-xs font-semibold text-white transition hover:bg-ink-700 disabled:opacity-40 dark:bg-ink-100 dark:text-ink-900"
        >
          {busy === "save" ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          저장
        </button>
        <button
          type="button"
          onClick={confirm}
          disabled={
            !available || dirty || busy !== null || !factbookNeedsConfirmation(factbook)
          }
          className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-accent px-4 text-xs font-semibold text-white transition hover:bg-teal-600 disabled:opacity-40"
          title={dirty ? "저장 후 확인할 수 있습니다" : undefined}
        >
          {busy === "confirm" ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <BadgeCheck className="h-4 w-4" />
          )}
          이 내용이 사실과 일치함을 확인합니다
        </button>
      </div>
    </div>
  );
}
