"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  ADMIN_SIGNUP_ALERT_THRESHOLD,
  CONTENT_HOLD_LABELS,
  HEARTBEAT_STALE_MS,
  MEASUREMENT_ENGINES,
  SUPPORT_KINDS,
  SUPPORT_MINUTES_MAX,
  SUPPORT_NOTE_MAX,
  actionsFor,
  engineLabelFor,
  type AdminAction,
  type ClinicBoard,
  type ClinicBoardRow,
} from "@/lib/clinic/admin-contracts";

interface Props {
  board: ClinicBoard | null;
  /** 읽기 실패 시 사유. board 가 null 이면 0 이 아니라 이 오류를 보여준다. */
  error: string | null;
}

const TONE: Record<AdminAction["tone"], string> = {
  primary: "bg-accent-600 text-white hover:bg-accent-700 dark:bg-accent-500 dark:hover:bg-accent-400",
  neutral:
    "border border-ink-300 text-ink-800 hover:bg-ink-100 dark:border-ink-700 dark:text-ink-100 dark:hover:bg-ink-800",
  danger: "border border-red-300 text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950",
};

function ago(ts: string | null | undefined): string {
  if (!ts) return "기록 없음";
  const ms = Date.now() - new Date(ts).getTime();
  if (!Number.isFinite(ms)) return "기록 없음";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "방금 전";
  if (m < 60) return `${m}분 전`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}시간 전` : `${Math.floor(h / 24)}일 전`;
}

export function AdminClinicBoard({ board, error }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  async function call(url: string, body: unknown, key: string, okText: string): Promise<boolean> {
    setBusy(key);
    setMessage(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) {
        let detail = text;
        try {
          detail = (JSON.parse(text) as { error?: string }).error ?? text;
        } catch {}
        throw new Error(detail || `HTTP ${res.status}`);
      }
      let dup = false;
      try {
        dup = Boolean((JSON.parse(text) as { duplicate?: boolean }).duplicate);
      } catch {}
      setMessage({ tone: "ok", text: dup ? "이미 대기 중인 요청이 있어 새로 만들지 않았습니다." : okText });
      router.refresh();
      return true;
    } catch (e) {
      setMessage({ tone: "bad", text: `요청 실패: ${e instanceof Error ? e.message : String(e)}` });
      return false;
    } finally {
      setBusy(null);
    }
  }

  function run(row: ClinicBoardRow, action: AdminAction) {
    if (action.confirm && !window.confirm(action.confirm)) return;
    const url = `/api/admin/clinics/${encodeURIComponent(row.slug)}/${action.endpoint}`;
    void call(url, action.body, `${row.slug}:${action.id}`, `${row.name}: ${action.label} 요청을 보냈습니다.`);
  }

  if (error || !board) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
        <h1 className="text-2xl font-semibold tracking-tight">병원 운영 보드</h1>
        <div
          role="alert"
          className="mt-6 rounded-xl border border-red-300 bg-red-50 px-5 py-4 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
        >
          보드 데이터를 읽지 못했습니다. 아래 값이 0 인 것이 아니라 아직 모르는 상태입니다.
          <div className="mt-1 break-words text-xs">{error ?? "알 수 없는 오류"}</div>
        </div>
      </main>
    );
  }

  const stale = !board.lastHeartbeatAt || Date.now() - new Date(board.lastHeartbeatAt).getTime() > HEARTBEAT_STALE_MS;

  return (
    <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-12">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">병원 운영 보드</h1>
        <p className="mt-1 text-sm text-ink-500">
          평소에는 혼자 돌아갑니다. 멈춘 곳과 예외만 여기서 처리합니다. 비용·시간은 {board.monthLabel}(KST) 기준.
        </p>
      </header>

      <div className="mt-6 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
        <div className={`rounded-xl border px-4 py-3 ${stale ? "border-red-300 dark:border-red-800" : "border-ink-200 dark:border-ink-800"}`}>
          <div className="text-xs text-ink-500">일꾼 마지막 박동</div>
          <div className={`mt-1 text-lg font-semibold ${stale ? "text-red-600 dark:text-red-400" : ""}`}>
            {ago(board.lastHeartbeatAt)}
          </div>
          {stale && <div className="mt-1 text-xs text-red-600 dark:text-red-400">2시간 넘게 박동이 없습니다 — 일꾼을 확인하세요.</div>}
        </div>
        <div className={`rounded-xl border px-4 py-3 ${board.signupsFlagged ? "border-amber-400 dark:border-amber-600" : "border-ink-200 dark:border-ink-800"}`}>
          <div className="text-xs text-ink-500">오늘 가입</div>
          <div className={`mt-1 text-lg font-semibold ${board.signupsFlagged ? "text-amber-600 dark:text-amber-400" : ""}`}>
            {board.signupsToday}건
          </div>
          {board.signupsFlagged && (
            <div className="mt-1 text-xs text-amber-700 dark:text-amber-300">
              하루 {ADMIN_SIGNUP_ALERT_THRESHOLD}건에 이르렀습니다 — 비정상 가입인지 확인하세요. 막으려면 SIGNUP_ENABLED=0.
            </div>
          )}
        </div>
      </div>

      {message && (
        <div
          role="status"
          className={`mt-4 rounded-lg border px-4 py-2 text-sm ${
            message.tone === "ok"
              ? "border-ink-200 bg-ink-50 text-ink-800 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-100"
              : "border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
          }`}
        >
          {message.text}
        </div>
      )}

      {board.rows.length === 0 ? (
        <p className="mt-8 text-sm text-ink-500">등록된 병원이 없습니다.</p>
      ) : (
        <ul className="mt-6 space-y-3">
          {board.rows.map((row) => {
            const actions = actionsFor(row);
            const attention = Boolean(row.blockedReason || row.heldReason);
            return (
              <li
                key={row.slug}
                className={`rounded-xl border px-4 py-4 sm:px-5 ${
                  row.blockedReason
                    ? "border-red-300 dark:border-red-800"
                    : attention
                      ? "border-amber-300 dark:border-amber-700"
                      : "border-ink-200 dark:border-ink-800"
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/${row.slug}`} className="text-base font-semibold text-ink-900 hover:underline dark:text-ink-50">
                    {row.name}
                  </Link>
                  <span className="rounded-full bg-ink-100 px-2 py-0.5 text-xs text-ink-700 dark:bg-ink-800 dark:text-ink-200">
                    {row.statusLabel}
                  </span>
                  {row.pendingRequest && (
                    <span className="rounded-full bg-accent-50 px-2 py-0.5 text-xs text-accent-700 dark:bg-accent-950 dark:text-accent-200">
                      요청 대기: {row.pendingRequest}
                    </span>
                  )}
                  {row.infoChangeRequests.length > 0 && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                      정보 변경 요청 {row.infoChangeRequests.length}건
                    </span>
                  )}
                  {row.cycleEnabled === false && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                      정기 재측정 멈춤
                    </span>
                  )}
                </div>

                <div className="mt-2 text-sm text-ink-700 dark:text-ink-200">
                  다음 동작 · {row.nextActionLabel}
                  {row.nextActionNote && <div className="mt-0.5 break-words text-xs text-ink-500">{row.nextActionNote}</div>}
                </div>

                {(row.heldReason || row.contentHoldReason || row.blockedReason) && (
                  <dl className="mt-2 space-y-1 text-xs">
                    {row.heldReason && <Reason label="공개 보류" text={row.heldReason} tone="warn" />}
                    {row.blockedReason && <Reason label="막힘" text={row.blockedReason} tone="bad" />}
                    {row.contentHoldReason && (
                      <Reason
                        label="콘텐츠 보류"
                        text={CONTENT_HOLD_LABELS[row.contentHoldReason] ?? row.contentHoldReason}
                        tone="warn"
                      />
                    )}
                  </dl>
                )}

                <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-xs text-ink-500 sm:grid-cols-4">
                  <Fact label="이번 달 원가" value={`$${row.monthCostUsd.toFixed(2)}`} />
                  <Fact label="응대 시간" value={`${row.monthSupportMinutes}분`} />
                  <Fact label="최근 7일 실패" value={`${row.openFailures7d}건`} bad={row.openFailures7d > 0} />
                  <Fact label="문의 데이터" value={row.inquiryEnabled ? "켜짐" : "꺼짐"} />
                  <Fact label="측정 엔진" value={row.engines.map(engineLabelFor).join(", ")} />
                </dl>

                {row.infoChangeRequests.length > 0 && (
                  <ul className="mt-3 space-y-2 text-xs">
                    {row.infoChangeRequests.map((request) => (
                      <li key={request.id} className="rounded-lg border border-amber-200 px-3 py-2 dark:border-amber-800">
                        <div className="whitespace-pre-wrap break-words text-ink-800 dark:text-ink-100">{request.note}</div>
                        <div className="mt-1.5 flex items-center justify-between gap-2 text-ink-500">
                          <span>{ago(request.createdAt)} · 반영은 직접 하고 닫습니다</span>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() =>
                              void call(
                                `/api/admin/clinics/${encodeURIComponent(row.slug)}/info-change`,
                                { id: request.id },
                                `${row.slug}:info:${request.id}`,
                                `${row.name}: 변경 요청을 닫았습니다.`,
                              )
                            }
                            className={`rounded-lg px-2.5 py-1 font-medium transition disabled:opacity-50 ${TONE.neutral}`}
                          >
                            처리 완료
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="mt-3 flex flex-wrap gap-2">
                  {actions.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      disabled={busy !== null}
                      onClick={() => run(row, a)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${TONE[a.tone]}`}
                    >
                      {busy === `${row.slug}:${a.id}` ? "보내는 중…" : a.label}
                    </button>
                  ))}
                </div>

                <EnginesForm row={row} busy={busy} onSubmit={call} />
                <SupportForm row={row} busy={busy} onSubmit={call} />
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}

function EnginesForm({
  row,
  busy,
  onSubmit,
}: {
  row: ClinicBoardRow;
  busy: string | null;
  onSubmit: (url: string, body: unknown, key: string, okText: string) => Promise<boolean>;
}) {
  const [picked, setPicked] = useState<string[]>(row.engines);
  const key = `${row.slug}:engines`;
  const changed = picked.length !== row.engines.length || picked.some((e) => !row.engines.includes(e));

  function toggle(engine: string) {
    setPicked((now) => (now.includes(engine) ? now.filter((e) => e !== engine) : [...now, engine]));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const removed = row.engines.filter((x) => !picked.includes(x));
    const note = removed.length
      ? `\n\n뺀 엔진(${removed.map(engineLabelFor).join(", ")})은 다음 측정부터 재지 않습니다. 실패로 멈춘 측정이 있으면 새로 재지 않고 그 측정을 남은 엔진으로 잇습니다.`
      : "";
    if (!window.confirm(`측정 엔진을 ${picked.map(engineLabelFor).join(", ")}(으)로 바꿉니다.${note}\n\n진행할까요?`)) return;
    await onSubmit(
      `/api/admin/clinics/${encodeURIComponent(row.slug)}/engines`,
      { engines: MEASUREMENT_ENGINES.filter((engine) => picked.includes(engine)) },
      key,
      `${row.name}: 측정 엔진 변경을 요청했습니다(다음 점검에서 반영).`,
    );
  }

  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-xs text-ink-500">측정 엔진 바꾸기</summary>
      <form onSubmit={submit} className="mt-2 flex flex-wrap items-center gap-3 text-xs">
        {MEASUREMENT_ENGINES.map((engine) => (
          <label key={engine} className="flex items-center gap-1.5">
            <input type="checkbox" checked={picked.includes(engine)} onChange={() => toggle(engine)} />
            {engineLabelFor(engine)}
          </label>
        ))}
        <button
          type="submit"
          disabled={busy !== null || picked.length === 0 || !changed}
          className="rounded-lg border border-ink-300 px-3 py-1.5 font-medium hover:bg-ink-100 disabled:opacity-50 dark:border-ink-700 dark:hover:bg-ink-800"
        >
          {busy === key ? "보내는 중…" : "바꾸기"}
        </button>
        <p className="w-full text-ink-400">엔진을 빼면 다음 달과 기준이 달라집니다. 한 달만 빼려면 보류 화면의 “이번 달만 성공 엔진으로 발행”을 쓰세요.</p>
      </form>
    </details>
  );
}

function SupportForm({
  row,
  busy,
  onSubmit,
}: {
  row: ClinicBoardRow;
  busy: string | null;
  onSubmit: (url: string, body: unknown, key: string, okText: string) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<string>(SUPPORT_KINDS[0]);
  const [minutes, setMinutes] = useState("");
  const [note, setNote] = useState("");
  const key = `${row.slug}:support`;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const ok = await onSubmit(
      "/api/admin/support-log",
      { brand: row.slug, kind, minutes: Number(minutes), note: note.trim() || undefined },
      key,
      `${row.name}: 응대 ${minutes}분을 기록했습니다.`,
    );
    if (ok) {
      setMinutes("");
      setNote("");
    }
  }

  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-xs text-ink-500">응대 시간 기록</summary>
      <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-2 text-xs">
        <label className="flex flex-col gap-1">
          종류
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            className="rounded-md border border-ink-300 bg-transparent px-2 py-1.5 dark:border-ink-700"
          >
            {SUPPORT_KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          분
          <input
            type="number"
            inputMode="numeric"
            min={0}
            max={SUPPORT_MINUTES_MAX}
            step={1}
            required
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            className="w-20 rounded-md border border-ink-300 bg-transparent px-2 py-1.5 dark:border-ink-700"
          />
        </label>
        <label className="flex min-w-[12rem] flex-1 flex-col gap-1">
          메모 (선택, {SUPPORT_NOTE_MAX}자까지)
          <input
            type="text"
            maxLength={SUPPORT_NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="rounded-md border border-ink-300 bg-transparent px-2 py-1.5 dark:border-ink-700"
          />
        </label>
        <button
          type="submit"
          disabled={busy !== null || minutes === ""}
          className="rounded-lg border border-ink-300 px-3 py-1.5 font-medium hover:bg-ink-100 disabled:opacity-50 dark:border-ink-700 dark:hover:bg-ink-800"
        >
          {busy === key ? "저장 중…" : "기록"}
        </button>
        <p className="w-full text-ink-400">시간과 종류만 남기세요. 메모에 환자 이름·연락처는 적지 않습니다.</p>
      </form>
    </details>
  );
}

function Reason({ label, text, tone }: { label: string; text: string; tone: "warn" | "bad" }) {
  const color = tone === "bad" ? "text-red-700 dark:text-red-300" : "text-amber-700 dark:text-amber-300";
  return (
    <div className="flex gap-2">
      <dt className={`shrink-0 font-medium ${color}`}>{label}</dt>
      <dd className="min-w-0 break-words text-ink-600 dark:text-ink-300">{text}</dd>
    </div>
  );
}

function Fact({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div>
      <dt className="inline text-ink-400">{label} </dt>
      <dd className={`inline ${bad ? "font-medium text-red-600 dark:text-red-400" : "text-ink-700 dark:text-ink-200"}`}>
        {value}
      </dd>
    </div>
  );
}
