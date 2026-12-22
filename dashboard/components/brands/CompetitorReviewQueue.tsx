"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { RecommendedCompetitor } from "@/lib/report/data";

function LogoBox({ name }: { name: string }) {
  return (
    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-ink-200 text-[15px] font-bold text-ink-700">
      {(name || "?").slice(0, 1)}
    </span>
  );
}

function ReviewCard({
  brand,
  rec,
  onDone,
}: {
  brand: string;
  rec: RecommendedCompetitor;
  onDone: (name: string) => void;
}) {
  const [busy, setBusy] = useState<null | "approve" | "dismiss">(null);
  const [error, setError] = useState(false);

  async function act(action: "approve" | "dismiss") {
    setBusy(action);
    setError(false);
    try {
      const res = await fetch(`/api/brands/${brand}/competitors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, name: rec.name, keywords: rec.aliases }),
      });
      if (!res.ok) throw new Error(await res.text());
      onDone(rec.name);
    } catch {
      setError(true);
      setBusy(null);
    }
  }

  return (
    <div className="flex h-[124px] w-full flex-col rounded-2xl border border-hairline bg-surface p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 break-all text-[14px] font-semibold leading-snug text-ink-900">
            {rec.name}
          </div>
          <div className="mt-0.5 text-[11px] tabular-nums text-ink-400">
            응답 {rec.hitCount}회 등장
          </div>
        </div>
        <LogoBox name={rec.name} />
      </div>
      <div className="mt-auto flex gap-2">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => act("dismiss")}
          className="flex-1 rounded-lg bg-ink-100 py-1.5 text-[12px] font-semibold text-ink-700 transition hover:bg-ink-200 disabled:opacity-50"
        >
          {busy === "dismiss" ? "처리 중…" : error ? "재시도" : "무시"}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => act("approve")}
          className="flex-1 rounded-lg bg-accent py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
        >
          {busy === "approve" ? "처리 중…" : "승인"}
        </button>
      </div>
    </div>
  );
}

export function CompetitorReviewQueue({
  brand,
  recommendations,
}: {
  brand: string;
  recommendations: RecommendedCompetitor[];
}) {
  const router = useRouter();
  const [resolved, setResolved] = useState<Set<string>>(new Set());

  const visible = recommendations.filter((r) => !resolved.has(r.name));

  function onDone(name: string) {
    setResolved((prev) => new Set(prev).add(name));
    // 서버 상태(brand_config / competitor_review)와 동기화 — 다음 렌더에 반영.
    router.refresh();
  }

  if (recommendations.length === 0) {
    return (
      <div className="rounded-2xl border border-hairline bg-surface p-8 text-center text-[13px] text-ink-400">
        검토할 자동탐지 경쟁사 후보가 없습니다.
      </div>
    );
  }

  if (visible.length === 0) {
    return (
      <div className="rounded-2xl border border-hairline bg-surface p-8 text-center text-[13px] text-ink-500">
        이번 후보를 모두 처리했습니다.
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
      {visible.map((rec) => (
        <ReviewCard key={rec.name} brand={brand} rec={rec} onDone={onDone} />
      ))}
    </div>
  );
}
