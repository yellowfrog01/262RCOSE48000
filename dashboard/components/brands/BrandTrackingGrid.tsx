"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { BrandConfig } from "@/lib/report/data";
import { CompetitorEditModal } from "./CompetitorEditModal";

type GridEntry = {
  id: string;
  name: string;
  nameEn?: string;
  keywords: string[];
  domains: string[];
  isOwn: boolean;
};

function EntryCard({ entry, onOpen }: { entry: GridEntry; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`group flex h-full min-h-[124px] w-full flex-col rounded-2xl border bg-surface p-4 text-left transition hover:border-ink-300 hover:shadow-sm ${
        entry.isOwn ? "border-accent ring-1 ring-accent/40" : "border-hairline"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 min-h-[2.5rem] break-all text-[14px] font-semibold leading-snug text-ink-900">
            {entry.name}
          </div>
          {entry.isOwn ? (
            <span className="mt-1 inline-block rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent">
              기존 브랜드
            </span>
          ) : entry.nameEn ? (
            <div className="mt-0.5 truncate font-mono text-[11px] text-ink-400">{entry.nameEn}</div>
          ) : null}
        </div>
      </div>
      {entry.keywords.length > 0 ? (
        <div className="mt-2 flex max-h-[2.5rem] flex-wrap gap-1 overflow-hidden">
          {entry.keywords.map((k, i) => (
            <span
              key={`${k}-${i}`}
              className={`inline-flex h-[1.125rem] max-w-full items-center rounded-md px-1.5 text-[10px] font-medium leading-none ${
                entry.isOwn ? "bg-accent-soft text-accent" : "bg-ink-100 text-ink-600"
              }`}
            >
              <span className="min-w-0 truncate">{k}</span>
            </span>
          ))}
        </div>
      ) : null}
    </button>
  );
}

function AddCard({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-full min-h-[124px] w-full flex-col items-center justify-center rounded-2xl border border-dashed border-hairline bg-surface/50 text-ink-400 transition hover:border-ink-300 hover:text-ink-600"
    >
      <span className="flex h-9 w-9 items-center justify-center rounded-full border border-hairline text-[18px] leading-none">
        +
      </span>
      <span className="mt-2 text-[11px]">경쟁사 직접 추가</span>
    </button>
  );
}

export function BrandTrackingGrid({
  brand,
  config,
  scope = "all",
}: {
  brand: string;
  config: BrandConfig;
  scope?: "own" | "competitors" | "all";
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<GridEntry | null>(null);
  const [creating, setCreating] = useState(false);

  const own: GridEntry = {
    id: "__own__",
    name: config.brand_name || "자사",
    nameEn: config.brand_name_en,
    keywords: config.brand_keywords,
    domains: config.brand_url ? [config.brand_url] : [],
    isOwn: true,
  };

  const competitors: GridEntry[] = config.competitors.map((c, i) => ({
    id: `comp-${i}`,
    name: c.name,
    keywords: c.keywords ?? [],
    domains: c.domains ?? [],
    isOwn: false,
  }));

  const entries =
    scope === "own" ? [own] : scope === "competitors" ? competitors : [own, ...competitors];

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
        {entries.map((entry) => (
          <EntryCard key={entry.id} entry={entry} onOpen={() => setEditing(entry)} />
        ))}
        {scope !== "own" ? <AddCard onClick={() => setCreating(true)} /> : null}
      </div>

      {editing ? (
        <CompetitorEditModal
          brand={brand}
          mode="edit"
          originalName={editing.name}
          initial={{ name: editing.name, keywords: editing.keywords, domains: editing.domains }}
          onClose={() => setEditing(null)}
          onSaved={() => router.refresh()}
        />
      ) : null}

      {creating ? (
        <CompetitorEditModal
          brand={brand}
          mode="create"
          initial={{ name: "", keywords: [], domains: [] }}
          onClose={() => setCreating(false)}
          onSaved={() => router.refresh()}
        />
      ) : null}
    </>
  );
}
