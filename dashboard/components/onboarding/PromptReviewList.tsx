"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/primitives/Card";
import { MAX_PROMPT_CHARS, MIN_PROMPT_CHARS } from "@/lib/onboarding/prompt-limits";

type Item = { prompt_id: string; prompt_text: string };

const ERRORS: Record<string, string> = {
  prompt_duplicate: "같은 질문이 이미 있습니다.",
  prompt_text_length: `질문은 ${MIN_PROMPT_CHARS}자 이상 ${MAX_PROMPT_CHARS}자 이하로 써주세요.`,
  prompt_limit: "질문을 더 추가할 수 없습니다. 먼저 몇 개를 빼주세요.",
  prompts_locked: "이미 확인이 끝나 질문을 바꿀 수 없습니다.",
  prompts_not_editable: "지금은 질문을 바꿀 수 없습니다.",
};

/** 질문 확인 단계의 편집 목록: 고치기·빼기·더하기. 개수(30개) 검사는 확인 버튼 쪽에서 한다. */
export function PromptReviewList({ brand, prompts }: { brand: string; prompts: Item[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [fresh, setFresh] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const url = `/api/brands/${encodeURIComponent(brand)}/prompts/review`;

  async function call(method: "POST" | "PATCH" | "DELETE", body: Record<string, string>) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(method === "DELETE" ? `${url}?prompt_id=${encodeURIComponent(body.prompt_id)}` : url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(ERRORS[data?.error] ?? "저장하지 못했습니다. 새로고침 후 다시 시도해주세요.");
        return false;
      }
      if (Array.isArray(data.warnings) && data.warnings.length) setMessage(data.warnings.join(" "));
      router.refresh();
      return true;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5">
      <ol className="space-y-2">
        {prompts.map((p) => (
          <li key={p.prompt_id} className="rounded-md border border-zinc-100 px-3 py-2 text-sm dark:border-zinc-800">
            {editing === p.prompt_id ? (
              <div className="flex flex-col gap-2">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  maxLength={MAX_PROMPT_CHARS + 50}
                  className="w-full rounded border border-zinc-300 p-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
                <div className="flex gap-2 text-xs">
                  <button type="button" disabled={busy} className="font-medium text-teal-700"
                    onClick={async () => { if (await call("PATCH", { prompt_id: p.prompt_id, prompt_text: draft })) setEditing(null); }}>
                    저장
                  </button>
                  <button type="button" className="text-zinc-500" onClick={() => setEditing(null)}>취소</button>
                </div>
              </div>
            ) : (
              <div className="flex items-start justify-between gap-3">
                <span>{p.prompt_text}</span>
                <span className="flex shrink-0 gap-3 text-xs">
                  <button type="button" disabled={busy} className="text-teal-700"
                    onClick={() => { setEditing(p.prompt_id); setDraft(p.prompt_text); }}>고치기</button>
                  <button type="button" disabled={busy} className="text-red-600"
                    onClick={() => call("DELETE", { prompt_id: p.prompt_id })}>빼기</button>
                </span>
              </div>
            )}
          </li>
        ))}
      </ol>
      <div className="mt-4 flex flex-col gap-2 border-t border-zinc-100 pt-4 dark:border-zinc-800">
        <label className="text-xs text-zinc-500" htmlFor="new-prompt">질문 더하기 ({MIN_PROMPT_CHARS}~{MAX_PROMPT_CHARS}자)</label>
        <div className="flex gap-2">
          <input id="new-prompt" value={fresh} onChange={(e) => setFresh(e.target.value)}
            className="flex-1 rounded border border-zinc-300 p-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" />
          <button type="button" disabled={busy || !fresh.trim()} className="rounded-md bg-accent px-3 py-2 text-sm text-white disabled:opacity-50"
            onClick={async () => { if (await call("POST", { prompt_text: fresh })) setFresh(""); }}>
            더하기
          </button>
        </div>
      </div>
      {message ? <p className="mt-3 text-xs text-amber-700">{message}</p> : null}
    </Card>
  );
}
