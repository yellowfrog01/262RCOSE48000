"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Card } from "@/components/primitives/Card";
import { InquiryUpload } from "@/components/onboarding/InquiryUpload";
import { INFO_CHANGE_NOTE_MAX, type OpenInfoChangeRequest } from "@/lib/clinic/info-change-contracts";
import type { ClinicInfoRow } from "@/lib/clinic/info-summary";

/** 제출을 마친 병원의 "병원 정보": 확인한 내용을 읽기 전용으로 보여 주고, 바꿀 내용은 요청으로 받는다. */
export function ClinicInfoSummary({
  brand,
  rows,
  openRequests,
  inquiryOpen,
  inquiryNotice,
}: {
  brand: string;
  rows: ClinicInfoRow[];
  /** 못 읽었으면 null */
  openRequests: OpenInfoChangeRequest[] | null;
  inquiryOpen: boolean;
  inquiryNotice: string | null;
}) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/brands/${encodeURIComponent(brand)}/onboarding/change-request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "요청을 보내지 못했습니다. 잠시 후 다시 시도해 주세요.");
      }
      setNote("");
      setMessage({ ok: true, text: "요청을 보냈습니다. 담당자가 확인한 뒤 반영합니다." });
      router.refresh();
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : "요청을 보내지 못했습니다." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card className="p-6">
        <h1 className="text-lg font-semibold">병원 정보</h1>
        <p className="mt-1 text-sm text-ink-500">확인해 주신 내용입니다. 측정과 콘텐츠가 이 내용을 바탕으로 만들어집니다.</p>
        <dl className="mt-4 divide-y divide-ink-100 text-sm dark:divide-ink-800">
          {rows.map((row) => (
            <div key={row.label} className="grid gap-1 py-2.5 sm:grid-cols-[12rem_1fr]">
              <dt className="text-ink-500">{row.label}</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-words text-ink-900 dark:text-ink-50">{row.values.join("\n")}</dd>
            </div>
          ))}
        </dl>
      </Card>

      <Card className="p-6">
        <h2 className="text-base font-semibold">바꿀 내용이 있나요?</h2>
        <p className="mt-1 text-sm text-ink-500">
          이 화면에서 직접 고칠 수는 없습니다. 바꿀 내용을 적어 보내 주시면 담당자가 확인한 뒤 반영합니다.
          환자 이름이나 연락처는 적지 말아 주세요.
        </p>
        <form onSubmit={submit} className="mt-3">
          <label htmlFor="info-change-note" className="sr-only">
            바꿀 내용
          </label>
          <textarea
            id="info-change-note"
            rows={3}
            maxLength={INFO_CHANGE_NOTE_MAX}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="예) 진료시간이 평일 오후 7시까지로 바뀌었습니다"
            className="w-full rounded-md border border-ink-300 bg-transparent p-2 text-sm dark:border-ink-700"
          />
          <div className="mt-2 flex flex-wrap items-center justify-end gap-3">
            {message ? (
              <span role="status" className={`text-sm ${message.ok ? "text-emerald-600" : "text-red-600"}`}>
                {message.text}
              </span>
            ) : null}
            <button
              type="submit"
              disabled={busy || !note.trim()}
              className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "보내는 중…" : "변경 요청 보내기"}
            </button>
          </div>
        </form>
        {openRequests === null ? (
          <p className="mt-3 text-sm text-ink-500">보내신 요청 목록을 불러오지 못했습니다.</p>
        ) : openRequests.length > 0 ? (
          <div className="mt-4">
            <h3 className="text-sm font-medium">확인 중인 요청</h3>
            <ul className="mt-2 space-y-2 text-sm text-ink-700 dark:text-ink-200">
              {openRequests.map((request) => (
                <li key={request.id} className="whitespace-pre-wrap break-words rounded-md bg-ink-50 px-3 py-2 dark:bg-ink-900">
                  {request.note}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Card>

      {inquiryOpen ? (
        <>
          {inquiryNotice ? <p className="text-sm text-ink-500">{inquiryNotice}</p> : null}
          <InquiryUpload brand={brand} />
        </>
      ) : null}
    </div>
  );
}
