"use client";

import { useState } from "react";
import { ShieldAlert } from "lucide-react";

/**
 * 근거 없는 브랜드 수치 체크리스트 — 검수자는 글 전체가 아니라 이 목록만
 * 확인한다. 사실의 주인은 고객이므로(factbook:write 고객 허용) 고객·운영자
 * 모두 "맞습니다"를 누를 수 있고, 확인된 수치는 팩트북 '쓸 수 있는 주장'에
 * 추가되어 다음 생성부터 근거 있는 재료가 된다.
 *
 * 미리보기(검수 액션 위치)와 제작 근거 탭이 공유한다.
 */
export function UnverifiedNumberChecklist({
  brand,
  entries,
  canManage,
}: {
  brand: string;
  entries: Array<{ claim: string; excerpt: string }>;
  /** true=운영자, false=고객(사장님) — 안내 문구만 달라진다 */
  canManage: boolean;
}) {
  const [promoted, setPromoted] = useState<
    Record<string, "done" | "error" | "busy">
  >({});

  async function promote(entry: { claim: string; excerpt: string }) {
    setPromoted((prev) => ({ ...prev, [entry.claim]: "busy" }));
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/factbook/entries`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            section: "claims",
            entry: entry.excerpt.replace(/…$/, "").trim() || entry.claim,
          }),
        },
      );
      if (!response.ok) throw new Error("promote failed");
      setPromoted((prev) => ({ ...prev, [entry.claim]: "done" }));
    } catch {
      setPromoted((prev) => ({ ...prev, [entry.claim]: "error" }));
    }
  }

  if (entries.length === 0) return null;

  return (
    <div className="rounded-2xl bg-amber-50/60 p-4 ring-1 ring-amber-200">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-700">
        <ShieldAlert className="h-3.5 w-3.5" /> 확인 필요 수치 {entries.length}건
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-amber-800/80">
        {canManage
          ? "AI가 쓴 브랜드 관련 수치 중 팩트북·지식에 근거가 없는 항목입니다. 사실이 맞으면 팩트북에 등록하고, 아니면 본문에서 수정해 주세요."
          : "본문 속 브랜드 관련 수치 중 아직 확인되지 않은 항목입니다. 사실이 맞으면 등록해 주세요 — 다음 콘텐츠부터 검증된 수치로 쓰입니다. 사실과 다르면 승인 전에 담당 매니저에게 알려 주세요."}
      </p>
      <ul className="mt-2 space-y-1.5">
        {entries.map((entry) => (
          <li
            key={entry.claim}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-white/80 px-3 py-2 text-xs"
          >
            <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 font-semibold tabular-nums text-amber-800">
              {entry.claim}
            </span>
            <span className="min-w-0 flex-1 text-ink-600">{entry.excerpt}</span>
            {promoted[entry.claim] === "done" ? (
              <span className="shrink-0 rounded bg-teal-50 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700">
                팩트북 등록됨
              </span>
            ) : (
              <button
                type="button"
                disabled={promoted[entry.claim] === "busy"}
                onClick={() => promote(entry)}
                className="shrink-0 rounded-md bg-ink-900 px-2 py-1 text-[10px] font-semibold text-white hover:bg-ink-700 disabled:opacity-50"
              >
                {promoted[entry.claim] === "busy"
                  ? "등록 중…"
                  : promoted[entry.claim] === "error"
                    ? "실패 — 다시 시도"
                    : "맞습니다 → 팩트북 등록"}
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[10px] leading-relaxed text-amber-700/70">
        등록하면 팩트북 &lsquo;쓸 수 있는 주장&rsquo;에 추가됩니다. 다음 생성부터는
        이 수치가 근거 있는 재료로 쓰입니다.
      </p>
    </div>
  );
}
