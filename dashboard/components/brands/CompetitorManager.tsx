"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Trash2, Plus, X, Check } from "lucide-react";

export interface ManagedCompetitor {
  name: string;
  keywords?: string[];
}

function LogoBox({ name }: { name: string }) {
  return (
    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-ink-200 text-[14px] font-bold text-ink-700">
      {(name || "?").slice(0, 1)}
    </span>
  );
}

function parseKeywords(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
}

async function post(
  brand: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const res = await fetch(`/api/brands/${brand}/competitors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

// ── 등록된 경쟁자 한 행 (보기 ↔ 편집) ─────────────────────────────────────
function CompetitorRow({
  brand,
  competitor,
  onChanged,
}: {
  brand: string;
  competitor: ManagedCompetitor;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(competitor.name);
  const [kw, setKw] = useState((competitor.keywords ?? []).join(", "));
  const [busy, setBusy] = useState<null | "save" | "delete">(null);
  const [error, setError] = useState(false);

  async function save() {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy("save");
    setError(false);
    const ok = await post(brand, {
      action: "update",
      name: competitor.name, // 원래 이름(식별자)
      newName: trimmed,
      keywords: parseKeywords(kw),
    });
    if (ok) {
      setEditing(false);
      onChanged();
    } else {
      setError(true);
    }
    setBusy(null);
  }

  async function remove() {
    if (!window.confirm(`"${competitor.name}" 경쟁자를 삭제할까요?`)) return;
    setBusy("delete");
    setError(false);
    const ok = await post(brand, { action: "delete", name: competitor.name });
    if (ok) onChanged();
    else {
      setError(true);
      setBusy(null);
    }
  }

  if (editing) {
    return (
      <div className="rounded-2xl border border-accent/40 bg-surface p-4">
        <div className="flex flex-col gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="경쟁사 이름"
            className="w-full rounded-lg border border-hairline bg-bg px-3 py-2 text-[13px] text-ink-900 outline-none focus:border-accent"
          />
          <input
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            placeholder="별칭 (쉼표로 구분: 이지케이, Easy-K, EasyK)"
            className="w-full rounded-lg border border-hairline bg-bg px-3 py-2 text-[13px] text-ink-900 outline-none focus:border-accent"
          />
        </div>
        <div className="mt-3 flex items-center justify-end gap-2">
          {error && <span className="mr-auto text-[12px] text-red-500">저장 실패</span>}
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setEditing(false);
              setName(competitor.name);
              setKw((competitor.keywords ?? []).join(", "));
            }}
            className="flex items-center gap-1 rounded-lg bg-ink-100 px-3 py-1.5 text-[12px] font-semibold text-ink-700 transition hover:bg-ink-200 disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" /> 취소
          </button>
          <button
            type="button"
            disabled={busy !== null || !name.trim()}
            onClick={save}
            className="flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" /> {busy === "save" ? "저장 중…" : "저장"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 rounded-2xl border border-hairline bg-surface p-4">
      <LogoBox name={competitor.name} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-semibold text-ink-900">{competitor.name}</div>
        {(competitor.keywords ?? []).length > 0 ? (
          <div className="mt-0.5 truncate text-[12px] text-ink-400">
            별칭 {competitor.keywords!.length} · {competitor.keywords!.join(", ")}
          </div>
        ) : (
          <div className="mt-0.5 text-[12px] text-ink-300">별칭 없음</div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => setEditing(true)}
          aria-label="수정"
          className="rounded-lg p-2 text-ink-500 transition hover:bg-ink-100 hover:text-ink-800"
        >
          <Pencil className="h-4 w-4" />
        </button>
        <button
          type="button"
          disabled={busy === "delete"}
          onClick={remove}
          aria-label="삭제"
          className="rounded-lg p-2 text-ink-500 transition hover:bg-red-50 hover:text-red-500 disabled:opacity-50"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

// ── 추가 폼 ───────────────────────────────────────────────────────────────
function AddForm({ brand, onAdded }: { brand: string; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kw, setKw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/brands/${brand}/competitors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "add", name: trimmed, keywords: parseKeywords(kw) }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data?.added === false) {
        setError("이미 등록된 경쟁사입니다");
        setBusy(false);
        return;
      }
      setName("");
      setKw("");
      setOpen(false);
      onAdded();
    } else {
      setError("추가 실패");
    }
    setBusy(false);
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-hairline bg-bg py-3 text-[13px] font-semibold text-ink-500 transition hover:border-accent hover:text-accent"
      >
        <Plus className="h-4 w-4" /> 경쟁사 추가
      </button>
    );
  }

  return (
    <div className="rounded-2xl border border-accent/40 bg-surface p-4">
      <div className="flex flex-col gap-2">
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="경쟁사 이름"
          className="w-full rounded-lg border border-hairline bg-bg px-3 py-2 text-[13px] text-ink-900 outline-none focus:border-accent"
        />
        <input
          value={kw}
          onChange={(e) => setKw(e.target.value)}
          placeholder="별칭 (쉼표로 구분, 선택)"
          className="w-full rounded-lg border border-hairline bg-bg px-3 py-2 text-[13px] text-ink-900 outline-none focus:border-accent"
        />
      </div>
      <div className="mt-3 flex items-center justify-end gap-2">
        {error && <span className="mr-auto text-[12px] text-red-500">{error}</span>}
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setOpen(false);
            setName("");
            setKw("");
            setError(null);
          }}
          className="rounded-lg bg-ink-100 px-3 py-1.5 text-[12px] font-semibold text-ink-700 transition hover:bg-ink-200 disabled:opacity-50"
        >
          취소
        </button>
        <button
          type="button"
          disabled={busy || !name.trim()}
          onClick={submit}
          className="rounded-lg bg-accent px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "추가 중…" : "추가"}
        </button>
      </div>
    </div>
  );
}

export function CompetitorManager({
  brand,
  competitors,
}: {
  brand: string;
  competitors: ManagedCompetitor[];
}) {
  const router = useRouter();
  const refresh = () => router.refresh();

  return (
    <div>
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-[16px] font-bold tracking-tight text-ink-900">
          등록된 경쟁사 <span className="text-ink-400 tabular-nums">{competitors.length}</span>
        </h2>
      </div>
      <div className="flex flex-col gap-2">
        {competitors.map((c) => (
          <CompetitorRow key={c.name} brand={brand} competitor={c} onChanged={refresh} />
        ))}
        {competitors.length === 0 && (
          <div className="rounded-2xl border border-hairline bg-surface p-6 text-center text-[13px] text-ink-400">
            아직 등록된 경쟁사가 없습니다. 아래에서 추가하거나 추천 후보를 승인하세요.
          </div>
        )}
        <AddForm brand={brand} onAdded={refresh} />
      </div>
    </div>
  );
}
