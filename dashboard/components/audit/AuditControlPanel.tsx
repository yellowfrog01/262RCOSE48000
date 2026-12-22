"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface CostEstimate {
  n_prompts: number;
  repeat_count: number;
  cycle: {
    n_calls: number;
    audit_model: string;
    parse_model: string;
    stages: {
      "02_generate": number;
      "03_audit": number;
      "03_basis": string;
      "04_parse": number;
    };
    total_usd: number;
  };
  last_actual?: {
    calls: number;
    cost_usd: number;
    avg_tokens_per_call: number;
    search_calls: number;
    model: string;
  };
  audit_only?: {
    n_calls: number;
    cost_usd: number;
    basis: string;
  };
}

interface JobStatus {
  job: {
    pid: number;
    max_calls: number;
    status: string;
    started_at: string;
  } | null;
  alive?: boolean;
  progress?: { done: number; total: number; max_calls: number; tail: string[] };
  log_tail?: string[];
}

export function AuditControlPanel({ brand }: { brand: string }) {
  const [n, setN] = useState<string>("10");
  const [estimate, setEstimate] = useState<CostEstimate | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [job, setJob] = useState<JobStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // 비용 추정 — n 값 변경시 debounce 후 호출
  useEffect(() => {
    setEstimating(true);
    setError(null);
    const handle = setTimeout(async () => {
      try {
        const url = `/api/brands/${brand}/cost-estimate${
          Number(n) > 0 ? `?n_calls=${Number(n)}` : ""
        }`;
        const r = await fetch(url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data: CostEstimate = await r.json();
        setEstimate(data);
      } catch (e) {
        setError(e instanceof Error ? e.message : "추정 실패");
      } finally {
        setEstimating(false);
      }
    }, 400);
    return () => clearTimeout(handle);
  }, [brand, n]);

  // 상태 폴링
  const pollOnce = useCallback(async () => {
    try {
      const r = await fetch(`/api/brands/${brand}/audit/status`, { cache: "no-store" });
      if (r.ok) setJob(await r.json());
    } catch {
      /* ignore */
    }
  }, [brand]);
  useEffect(() => {
    void pollOnce();
  }, [pollOnce]);

  const startPolling = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(pollOnce, 2000);
  }, [pollOnce]);
  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);
  useEffect(() => () => stopPolling(), [stopPolling]);

  // 실행 중이면 폴링 켜기, 끝나면 폴링 끄기
  useEffect(() => {
    if (job?.alive) startPolling();
    else stopPolling();
  }, [job?.alive, startPolling, stopPolling]);

  async function onStart() {
    setError(null);
    const maxCalls = Math.floor(Number(n));
    if (!maxCalls || maxCalls <= 0) {
      setError("호출 수를 1 이상 입력");
      return;
    }
    try {
      const r = await fetch(`/api/brands/${brand}/audit/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ max_calls: maxCalls }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
      await pollOnce();
      startPolling();
    } catch (e) {
      setError(e instanceof Error ? e.message : "시작 실패");
    }
  }

  async function onStop() {
    setError(null);
    try {
      const r = await fetch(`/api/brands/${brand}/audit/stop`, { method: "POST" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await pollOnce();
    } catch (e) {
      setError(e instanceof Error ? e.message : "정지 실패");
    }
  }

  const cycle = estimate?.cycle;
  const auditOnly = estimate?.audit_only;
  const last = estimate?.last_actual;
  const isRunning = !!job?.alive;
  const progress = job?.progress;
  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : 0;

  return (
    <section className="rounded-xl border border-ink-200 bg-white p-5 dark:border-ink-800 dark:bg-ink-950">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
          감사 실행 (N건 제한 + 비용 추정)
        </h3>
        <span className="text-[11px] text-ink-500 dark:text-ink-400">
          03_run_audit를 N건 제한으로 백그라운드 실행
        </span>
      </div>

      {/* 비용 박스 */}
      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="rounded-lg border border-ink-200 bg-ink-50 p-3 dark:border-ink-700 dark:bg-ink-900/60">
          <div className="text-[10px] uppercase tracking-wider text-ink-500 dark:text-ink-400">
            한 사이클 (02 → 03 → 04) 예상 비용
          </div>
          {cycle ? (
            <>
              <div className="mt-1 text-2xl font-semibold tabular-nums text-ink-900 dark:text-ink-50">
                ~ ${cycle.total_usd.toFixed(2)}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-ink-600 dark:text-ink-300">
                {estimate?.n_prompts} 프롬프트 × n={estimate?.repeat_count} ={" "}
                {cycle.n_calls} 호출
              </div>
              <ul className="mt-2 space-y-0.5 text-[11px] text-ink-700 dark:text-ink-200">
                <li>02 생성: ${cycle.stages["02_generate"].toFixed(3)}</li>
                <li>
                  03 감사 ({cycle.audit_model}): ${cycle.stages["03_audit"].toFixed(3)}{" "}
                  <span className="text-ink-400 dark:text-ink-500">
                    ({cycle.stages["03_basis"]})
                  </span>
                </li>
                <li>04 파싱 ({cycle.parse_model}): ${cycle.stages["04_parse"].toFixed(3)}</li>
              </ul>
            </>
          ) : (
            <div className="mt-1 text-xs text-ink-500 dark:text-ink-400">계산 중…</div>
          )}
        </div>

        <div className="rounded-lg border border-accent/30 bg-accent-soft p-3 dark:bg-accent/10">
          <div className="text-[10px] uppercase tracking-wider text-ink-500 dark:text-ink-400">
            이번 실행 비용 (N건 단독)
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <input
              type="number"
              min={1}
              value={n}
              onChange={(e) => setN(e.target.value)}
              disabled={isRunning}
              className="w-24 rounded-md border border-ink-200 bg-white px-2 py-1 text-sm tabular-nums text-ink-900 focus:border-accent focus:outline-none disabled:opacity-50 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-100"
            />
            <span className="text-xs text-ink-500 dark:text-ink-400">건 호출</span>
            {auditOnly ? (
              <span className="ml-auto text-xl font-semibold tabular-nums text-accent">
                ~ ${auditOnly.cost_usd.toFixed(3)}
              </span>
            ) : null}
          </div>
          <div className="mt-1 text-[11px] text-ink-600 dark:text-ink-300">
            {estimating
              ? "계산 중…"
              : auditOnly
              ? `${auditOnly.basis} 기반 추정 · ${cycle?.audit_model}`
              : "—"}
          </div>
          {last ? (
            <div className="mt-2 border-t border-ink-200 pt-1.5 text-[10px] text-ink-500 dark:border-ink-700 dark:text-ink-400">
              참고: 직전 audit {last.calls}건 실측 ${last.cost_usd} ({last.model})
            </div>
          ) : null}
        </div>
      </div>

      {/* 실행 버튼 + 상태 */}
      <div className="mt-4 flex items-center gap-2">
        {!isRunning ? (
          <button
            type="button"
            onClick={onStart}
            disabled={estimating || Number(n) <= 0}
            className="rounded-md bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {n}건 실행 시작
          </button>
        ) : (
          <button
            type="button"
            onClick={onStop}
            className="rounded-md border border-rose-400 bg-rose-50 px-4 py-1.5 text-sm font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-700 dark:bg-rose-900/30 dark:text-rose-200"
          >
            정지 (현재까지 응답은 저장됨)
          </button>
        )}
        {job?.job ? (
          <span className="text-[11px] text-ink-500 dark:text-ink-400">
            상태: <strong className="text-ink-700 dark:text-ink-200">{job.job.status}</strong> ·
            요청 {job.job.max_calls}건 · pid {job.job.pid}
          </span>
        ) : null}
      </div>

      {/* 진행 표시 */}
      {progress && progress.total > 0 ? (
        <div className="mt-3">
          <div className="flex items-baseline justify-between text-[11px] tabular-nums text-ink-600 dark:text-ink-300">
            <span>
              {progress.done} / {Math.min(progress.total, progress.max_calls)} 완료
            </span>
            <span>{pct}%</span>
          </div>
          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
            <div
              className="h-full bg-accent transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      ) : null}

      {/* 로그 tail */}
      {job?.log_tail && job.log_tail.length > 0 ? (
        <details className="mt-3 group">
          <summary className="cursor-pointer text-[11px] font-medium text-ink-600 dark:text-ink-300">
            로그 tail (최근 {job.log_tail.length}줄) ▾
          </summary>
          <pre className="mt-1.5 max-h-48 overflow-auto rounded-md border border-ink-200 bg-ink-50 p-2 text-[11px] leading-snug text-ink-700 dark:border-ink-800 dark:bg-ink-900 dark:text-ink-300">
            {job.log_tail.join("\n")}
          </pre>
        </details>
      ) : null}

      {error ? (
        <div className="mt-3 rounded-md border border-rose-300 bg-rose-50 px-2 py-1.5 text-[11px] text-rose-700 dark:border-rose-700 dark:bg-rose-900/30 dark:text-rose-200">
          ⚠ {error}
        </div>
      ) : null}
    </section>
  );
}
