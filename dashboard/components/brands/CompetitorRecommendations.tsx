"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { RecommendedCompetitor } from "@/lib/report/data";
import { CompetitorEditModal } from "./CompetitorEditModal";

function RecCard({
  brand,
  rec,
  onDone,
}: {
  brand: string;
  rec: RecommendedCompetitor;
  onDone: (name: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState(false);

  async function dismiss() {
    setBusy(true);
    setError(false);
    try {
      const res = await fetch(`/api/brands/${brand}/competitors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "dismiss", name: rec.name }),
      });
      if (!res.ok) throw new Error(await res.text());
      onDone(rec.name);
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  return (
    <div className="flex h-[124px] w-full flex-col rounded-2xl border border-hairline bg-surface p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 break-all text-[14px] font-semibold leading-snug text-ink-900">
            {rec.name}
          </div>
          <div className="mt-0.5 text-[11px] tabular-nums text-ink-400">응답 {rec.hitCount}회 등장</div>
        </div>
      </div>
      <div className="mt-auto flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={dismiss}
          className="flex-1 rounded-lg bg-ink-100 py-1.5 text-[12px] font-semibold text-ink-700 transition hover:bg-ink-200 disabled:opacity-50"
        >
          {busy ? "처리 중…" : error ? "재시도" : "무시"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setEditing(true)}
          className="flex-1 rounded-lg bg-accent py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
        >
          추가
        </button>
      </div>

      {editing ? (
        <CompetitorEditModal
          brand={brand}
          mode="create"
          createAction="approve"
          initial={{ name: rec.name, keywords: rec.aliases, domains: [] }}
          onClose={() => setEditing(false)}
          onSaved={() => onDone(rec.name)}
        />
      ) : null}
    </div>
  );
}

export function CompetitorRecommendations({
  brand,
  recommendations,
}: {
  brand: string;
  recommendations: RecommendedCompetitor[];
}) {
  const router = useRouter();
  const [resolved, setResolved] = useState<Set<string>>(new Set());

  const visible = recommendations.filter((r) => !resolved.has(r.name));
  if (visible.length === 0) return null;

  function onDone(name: string) {
    setResolved((prev) => new Set(prev).add(name));
    router.refresh();
  }

  return (
    <div>
      <div className="mb-3">
        <h2 className="text-[16px] font-bold tracking-tight text-ink-900">
          경쟁사 추천 <span className="text-ink-400 tabular-nums">{visible.length}</span>
        </h2>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
        {visible.map((rec) => (
          <RecCard key={rec.name} brand={brand} rec={rec} onDone={onDone} />
        ))}
      </div>
    </div>
  );
}
