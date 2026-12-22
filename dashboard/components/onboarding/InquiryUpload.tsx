"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Loader2, Paperclip } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import {
  type ParsedInquiryTable,
  INQUIRY_CONSENT_TEXT,
  INQUIRY_PARSE_MESSAGES,
  MAX_ROWS,
  maskRows,
  parseInquiryFile,
  type MaskResult,
} from "@/lib/clinic/inquiry-mask";
import { fetchInquiryEnabled, sendInquiryUpload } from "@/lib/clinic/inquiry-client";

const SAMPLE_SIZE = 5;
const SEND_ERRORS: Record<string, string> = {
  inquiry_disabled: "이 병원은 문의 첨부를 쓸 수 없습니다. 파일 없이 그대로 진행하셔도 됩니다.",
  questions_locked: "질문 확인이 끝나 문의 파일을 더 받을 수 없습니다.",
  upload_in_progress: "이전에 보낸 문의를 아직 처리하고 있습니다. 잠시 뒤에 다시 시도하거나, 파일 없이 진행하셔도 됩니다.",
  too_many_rows: "문의가 너무 많습니다. 최근 문의만 남겨 다시 올려 주시거나, 파일 없이 그대로 진행하셔도 됩니다.",
  body_too_large: "보낼 내용이 너무 큽니다. 최근 문의만 남겨 다시 올려 주시거나, 파일 없이 그대로 진행하셔도 됩니다.",
  consent_version_mismatch: "동의 문구가 바뀌었습니다. 화면을 새로고침한 뒤 다시 시도하시거나, 파일 없이 진행하셔도 됩니다.",
};

/**
 * 문의 데이터 첨부(선택). 병원에 inquiry_enabled 가 켜져 있을 때만 보인다.
 * 파일은 이 컴포넌트 안에서만 읽는다 — 서버로는 마스킹된 문장 목록만 JSON 으로 보낸다(File 은 보내지 않는다).
 * 제출 버튼과 독립이라 파일이 없거나 실패해도 폼 제출을 막지 않는다.
 */
export function InquiryUpload({ brand }: { brand: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [result, setResult] = useState<MaskResult | null>(null);
  // 파일 전체가 아니라 읽은 표만 메모리에 둔다(열 고르기용). 서버로는 가지 않는다.
  const [table, setTable] = useState<ParsedInquiryTable | null>(null);
  const [fileName, setFileName] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchInquiryEnabled(brand).then((value) => {
      if (alive) setEnabled(value);
    });
    return () => {
      alive = false;
    };
  }, [brand]);

  if (!enabled) return null;

  async function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    setResult(null);
    setTable(null);
    setSent(null);
    setConsent(false);
    setProblem(null);
    if (!file) return;
    setFileName(file.name);
    const parsed = await parseInquiryFile(file);
    if ("error" in parsed) {
      setProblem(INQUIRY_PARSE_MESSAGES[parsed.error]);
      return;
    }
    applyMask(parsed);
  }

  function applyMask(parsed: ParsedInquiryTable, pickColumn?: number) {
    let masked: MaskResult;
    try {
      masked = maskRows(parsed.rows, parsed.headers, { pickColumn });
    } catch {
      setProblem(INQUIRY_PARSE_MESSAGES.unreadable);
      return;
    }
    setTable(parsed);
    if (!masked.needsPick && masked.masked.length === 0) {
      setProblem(INQUIRY_PARSE_MESSAGES.empty);
      return;
    }
    setResult(masked);
  }

  async function onSend() {
    if (!result || !consent || result.needsPick || result.masked.length === 0) return;
    setBusy(true);
    setProblem(null);
    const outcome = await sendInquiryUpload(brand, { masked: result.masked });
    setBusy(false);
    if (outcome.ok) {
      setSent(outcome.rowCount);
      setResult(null);
      return;
    }
    setProblem(
      SEND_ERRORS[outcome.error] ??
        "문의를 보내지 못했습니다. 잠시 후 다시 시도하시거나, 파일 없이 그대로 진행하셔도 됩니다.",
    );
  }

  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold">4. 최근 문의 파일 첨부 (선택)</h2>
      <p className="mt-0.5 text-xs text-zinc-500">
        환자 문의 목록(엑셀·csv)을 올려 주시면 실제 문의에 가까운 질문을 만드는 데 씁니다. 없어도 그대로 진행됩니다.
        파일은 이 화면 안에서만 읽고, 이름·연락처를 지운 문장만 보냅니다.
      </p>

      <label className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded-md border border-zinc-300 px-3 py-2 text-sm hover:bg-zinc-50 dark:border-zinc-600 dark:hover:bg-zinc-800">
        <Paperclip size={14} />
        {fileName && result ? "다른 파일 고르기" : "파일 고르기"}
        <input type="file" accept=".xlsx,.csv,.tsv,.txt" className="hidden" onChange={onPick} />
      </label>

      {problem ? <p className="mt-2 text-sm text-amber-700">{problem}</p> : null}
      {sent !== null ? (
        <p className="mt-2 inline-flex items-center gap-1 text-sm text-emerald-600">
          <CheckCircle2 size={15} /> 문의 {sent}건을 보냈습니다. 요약이 끝나면 질문을 만들 때 반영됩니다.
        </p>
      ) : null}

      {result ? (
        <div className="mt-3 space-y-3 text-sm">
          <div>
            <div className="font-medium">보내지 않는 열 (이름·연락처 등)</div>
            <p className="text-xs text-zinc-600 dark:text-zinc-300">
              {result.removedColumns.length > 0 ? result.removedColumns.join(", ") : "해당하는 열을 찾지 못했습니다"}
            </p>
          </div>
          <div>
            <div className="font-medium">보내는 열</div>
            <p className="text-xs text-zinc-600 dark:text-zinc-300">{result.keptColumns.join(", ") || "-"}</p>
            {result.droppedColumns.length > 0 ? (
              <p className="text-xs text-zinc-400">제외한 열: {result.droppedColumns.join(", ")}</p>
            ) : null}
          </div>
          {result.needsPick ? (
            <div className="rounded-md border border-amber-300 p-2.5">
              <div className="font-medium">문의 내용이 들어 있는 열을 하나 골라 주세요</div>
              <p className="text-xs text-zinc-500">
                문의 열을 자동으로 찾지 못했습니다. 고르시기 전에는 아무것도 보내지 않습니다. 이름·번호만 있는 열은 고르지 마세요.
              </p>
              {result.candidates.length === 0 ? (
                <p className="mt-1 text-xs text-amber-700">고를 수 있는 글 열이 없습니다. 파일 없이 그대로 진행하셔도 됩니다.</p>
              ) : (
                <ul className="mt-2 space-y-1.5">
                  {result.candidates.map((c) => (
                    <li key={c.index}>
                      <button
                        type="button"
                        onClick={() => table && applyMask(table, c.index)}
                        className="w-full rounded-md border border-zinc-300 p-2 text-left text-xs hover:bg-zinc-50 dark:border-zinc-600 dark:hover:bg-zinc-800"
                      >
                        <span className="font-medium">{c.name}</span>
                        <span className="mt-0.5 block text-zinc-500">{c.samples.join(" · ") || "(빈 열)"}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
          <p className="text-xs text-zinc-600 dark:text-zinc-300">
            {result.needsPick ? "" : result.newestBy === "date"
              ? `'${result.dateColumn}' 열 기준으로 가장 최근 문의 ${result.masked.length}건을 보냅니다.`
              : `날짜 열을 찾지 못해 파일의 마지막 ${result.masked.length}건을 최근 문의로 보냅니다.`}
            {result.totalRows > MAX_ROWS ? ` (전체 ${result.totalRows}건 중)` : ""}
          </p>
          {result.needsPick ? null : (
          <>
          <div>
            <div className="font-medium">보내는 모습 미리보기 (앞 {Math.min(SAMPLE_SIZE, result.masked.length)}건)</div>
            <ul className="mt-1 space-y-1 rounded-md bg-zinc-50 p-2 text-xs leading-5 dark:bg-zinc-800/60">
              {result.masked.slice(0, SAMPLE_SIZE).map((row, index) => (
                <li key={index} className="break-words">
                  {row}
                </li>
              ))}
            </ul>
            <p className="mt-1 text-xs text-zinc-500">
              전화번호·주민번호·이메일 모양은 자동으로 가렸습니다. 글 속에 적힌 이름은 남아 있을 수 있으니 미리보기에서 확인해 주세요.
            </p>
          </div>
          <label className="flex cursor-pointer items-start gap-2 rounded-md border border-zinc-200 p-2.5 text-xs leading-5 dark:border-zinc-700">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-0.5"
            />
            <span>{INQUIRY_CONSENT_TEXT}</span>
          </label>
          </>
          )}
          <button
            type="button"
            onClick={onSend}
            disabled={!consent || busy || result.needsPick}
            className="inline-flex items-center gap-2 rounded-md bg-accent px-3 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : null}
            마스킹한 문의 {result.masked.length}건 보내기
          </button>
        </div>
      ) : null}
    </Card>
  );
}
