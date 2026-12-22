"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { Snapshot, SnapshotCard } from "@/lib/report/history";
import type { CategoryCard } from "@/types";
import { autoCI95Pct, isNEffValid, mde80Pct } from "@/lib/stats";
import { CoreCards, PreviousCard } from "./CoreCards";

// MDE 미만 델타의 색·부호 강조 금지(방법 페이지 독트린과 동일) — 판정 불가 시 폴백 임계값.
const FALLBACK_MDE_PP = 3.0;


// 현재 회차 표본수가 이 값 미만이면 라인을 점선 처리 + ⚠ — 유형마다 분모가 다르므로 코드별 판정.
const LOW_SAMPLE_N = 30;

// 카테고리별 라인 정의 — color는 어두운/밝은 모드 모두에서 가독성 OK인 톤으로.
type MetricCode = "NEUTRAL" | "BRAND_ONLY" | "COMP_ONLY" | "H2H";

const CARD_CONFIG: { code: MetricCode; label: string; color: string }[] = [
  { code: "NEUTRAL", label: "중립 언급률", color: "#3b82f6" },
  { code: "BRAND_ONLY", label: "브랜드 긍정률", color: "#8b5cf6" },
  { code: "COMP_ONLY", label: "경쟁사 대안 노출률", color: "#14b8a6" },
  { code: "H2H", label: "직접 비교 지표", color: "#ef4444" },
];

type TrendPoint = {
  label: string;
  NEUTRAL: number | null;
  BRAND_ONLY: number | null;
  COMP_ONLY: number | null;
  H2H: number | null;
};

// "20260424-003520" → "4/24"
function compactDate(ts: string): string {
  if (ts.length < 8) return ts;
  const m = parseInt(ts.slice(4, 6), 10);
  const d = parseInt(ts.slice(6, 8), 10);
  return `${m}/${d}`;
}

// audit_end (ISO) → "M/D"
function compactDateFromIso(iso: string | null | undefined): string {
  if (!iso) return "현재";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "현재";
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}

// 카드의 "표시 값" — effective(보정) 우선, 없으면 primary.
function valueOf(c: SnapshotCard | CategoryCard): number {
  const eff = (c as SnapshotCard).effective_primary_value ?? c.effective_primary_value;
  const denom = (c as SnapshotCard).effective_denom ?? c.effective_denom;
  if (denom && denom > 0 && typeof eff === "number") return eff;
  return c.primary_metric_value || 0;
}

// 현재 회차 카드(CategoryCard)의 표본수/성공수 — 신뢰구간·표본 경고용.
function denomOf(c: CategoryCard): number {
  if (c.effective_denom && c.effective_denom > 0) return c.effective_denom;
  return c.primary_metric_denom || c.total_rows || 0;
}
function countOf(c: CategoryCard): number {
  if (c.effective_denom && c.effective_denom > 0) return c.effective_primary_count;
  return c.primary_metric_count || 0;
}
// 질문-군집 보정 유효표본 n_eff — denomOf 와 같은 축(보정/원시) 선택. 구 데이터엔 null.
function nEffOf(c: CategoryCard): number | null {
  if (c.effective_denom && c.effective_denom > 0) return c.effective_n_eff ?? null;
  return c.primary_metric_n_eff ?? null;
}

function deltaSummary(points: TrendPoint[]) {
  if (points.length < 2) return [];
  const current = points[points.length - 1];
  const previous = points[points.length - 2];
  return CARD_CONFIG.map((cfg) => {
    const now = current[cfg.code];
    const before = previous[cfg.code];
    if (now === null || before === null) {
      return { ...cfg, now, before, delta: null, relative: null };
    }
    const delta = now - before;
    const relative = before === 0 ? null : (delta / before) * 100;
    return { ...cfg, now, before, delta, relative };
  });
}

function signed(value: number, suffix = "") {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}${suffix}`;
}

function axisDomain(points: TrendPoint[]): [number, number] {
  const values = points
    .flatMap((p) => CARD_CONFIG.map((cfg) => p[cfg.code]))
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (values.length === 0) return [0, 100];

  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(4, max - min);
  const pad = Math.max(2, span * 0.22);
  const lo = Math.max(0, Math.floor((min - pad) / 5) * 5);
  const hi = Math.min(100, Math.ceil((max + pad) / 5) * 5);
  if (lo === hi) {
    return [Math.max(0, lo - 5), Math.min(100, hi + 5)];
  }
  return [lo, hi];
}

export function TrendChart({
  brand,
  history,
  currentCards,
  currentAuditEnd,
  showStats = true,
  showCompactCards = false,
  previousCardByCode = {},
  previousLabel = null,
}: {
  brand: string;
  history: Snapshot[];
  currentCards: CategoryCard[];
  currentAuditEnd: string | null | undefined;
  // 그래프 아래 4유형 현재값·델타·신뢰구간 카드 그리드 표시 여부 (개요에서는 끔).
  showStats?: boolean;
  showCompactCards?: boolean;
  previousCardByCode?: Record<string, PreviousCard>;
  previousLabel?: string | null;
}) {
  const points: TrendPoint[] = [
    ...history.map((s) => {
      const byCode: Record<string, SnapshotCard> = Object.fromEntries(
        (s.category_cards ?? []).map((c) => [c.category_code, c]),
      );
      return {
        label: compactDate(s.timestamp),
        NEUTRAL: byCode.NEUTRAL ? valueOf(byCode.NEUTRAL) : null,
        BRAND_ONLY: byCode.BRAND_ONLY ? valueOf(byCode.BRAND_ONLY) : null,
        COMP_ONLY: byCode.COMP_ONLY ? valueOf(byCode.COMP_ONLY) : null,
        H2H: byCode.H2H ? valueOf(byCode.H2H) : null,
      };
    }),
    // 가장 오른쪽 = 현재 회차
    (() => {
      const byCode: Record<string, CategoryCard> = Object.fromEntries(
        currentCards.map((c) => [c.category_code, c]),
      );
      return {
        label: compactDateFromIso(currentAuditEnd),
        NEUTRAL: byCode.NEUTRAL ? valueOf(byCode.NEUTRAL) : null,
        BRAND_ONLY: byCode.BRAND_ONLY ? valueOf(byCode.BRAND_ONLY) : null,
        COMP_ONLY: byCode.COMP_ONLY ? valueOf(byCode.COMP_ONLY) : null,
        H2H: byCode.H2H ? valueOf(byCode.H2H) : null,
      };
    })(),
  ];
  const deltas = deltaSummary(points);
  const domain = axisDomain(points);

  // 현재 회차의 유형별 표본수/성공수/유효표본 — 신뢰구간·점선 판정에 사용.
  const currentMeta: Record<string, { count: number; denom: number; nEff: number | null }> =
    Object.fromEntries(
      currentCards.map((c) => [
        c.category_code,
        { count: countOf(c), denom: denomOf(c), nEff: nEffOf(c) },
      ]),
    );
  const isLowSample = (code: string) => {
    const d = currentMeta[code]?.denom ?? 0;
    return d > 0 && d < LOW_SAMPLE_N;
  };

  return (
    <div className="rounded-2xl border border-hairline bg-surface px-5 py-4">
      {showCompactCards ? (
        <div className="mb-4">
          <CoreCards
            brand={brand}
            cards={currentCards}
            previousCardByCode={previousCardByCode}
            previousLabel={previousLabel}
            compact
          />
        </div>
      ) : null}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">회차별 핵심 지표 추이</h3>
          <p className="mt-0.5 text-[11px] text-ink-500 dark:text-ink-400">
            {history.length === 0
              ? "첫 측정값을 기준점으로 표시했습니다. 다음 진단부터 선과 변화량이 이어집니다."
              : `${points.length}개 회차의 동일 지표를 비교합니다.`}
          </p>
        </div>
        {history.length === 0 ? (
          <span className="rounded-full bg-ink-100 px-2.5 py-1 text-[10px] font-medium text-ink-600 dark:bg-ink-800 dark:text-ink-300">
            첫 회차
          </span>
        ) : null}
      </div>
      <ResponsiveContainer width="100%" height={260}>
        <AreaChart data={points} margin={{ top: 8, right: 12, left: -10, bottom: 0 }}>
          <defs>
            {CARD_CONFIG.map((cfg) => (
              <linearGradient key={cfg.code} id={`tc-${cfg.code}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={cfg.color} stopOpacity={0.15} />
                <stop offset="100%" stopColor={cfg.color} stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
          />
          <YAxis
            unit="%"
            domain={domain}
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
            width={44}
          />
          <Tooltip
            formatter={(v: number | string) =>
              v == null ? "—" : `${Number(v).toFixed(1)}%`
            }
            contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
            labelStyle={{ fontWeight: 600 }}
          />
          {CARD_CONFIG.map((cfg) => {
            const low = isLowSample(cfg.code);
            return (
              <Area
                key={cfg.code}
                type="monotone"
                dataKey={cfg.code}
                name={low ? `${cfg.label} ⚠` : cfg.label}
                stroke={cfg.color}
                strokeWidth={2}
                strokeDasharray={low ? "5 4" : undefined}
                fill={`url(#tc-${cfg.code})`}
                dot={{ r: 2.5, strokeWidth: 0, fill: cfg.color }}
                activeDot={{ r: 4 }}
                connectNulls
                isAnimationActive={false}
              />
            );
          })}
        </AreaChart>
      </ResponsiveContainer>
      {/* 범례 — 그래프 아래 (도메인별 인용 추이 형식) */}
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
        {CARD_CONFIG.map((cfg) => {
          const low = isLowSample(cfg.code);
          return (
            <span
              key={cfg.code}
              className="inline-flex items-center gap-1.5 text-[12px] font-medium"
              style={{ color: cfg.color }}
            >
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: cfg.color }} />
              {cfg.label}
              {low ? " ⚠" : ""}
            </span>
          );
        })}
      </div>
      {showStats ? (
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {deltas.map((d) => {
          // 화면-독트린 일치: 카드별 MDE(없으면 3pp) 미만의 변화는 "검출 한계 미만"
          // — 개선/악화 색으로 강조하지 않는다 (method 페이지의 MDE 원칙과 동일).
          const meta = currentMeta[d.code];
          const mde =
            meta && meta.denom > 0
              ? mde80Pct(meta.count, meta.denom, meta.nEff).mdePp
              : 0;
          const threshold = Math.max(mde, FALLBACK_MDE_PP);
          const belowMde = d.delta !== null && Math.abs(d.delta) < threshold;
          const tone =
            d.delta === null || belowMde
              ? "text-ink-500 dark:text-ink-400"
            : d.delta > 0
              ? "text-teal-700 dark:text-teal-300"
              : d.delta < 0
              ? "text-rose-700 dark:text-rose-300"
              : "text-ink-500 dark:text-ink-400";
          return (
            <div
              key={d.code}
              className="rounded-md border border-ink-200 bg-ink-50 px-3 py-2 dark:border-ink-800 dark:bg-ink-900/40"
            >
              <div className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: d.color }} />
                <span className="truncate text-[11px] font-medium text-ink-700 dark:text-ink-200">
                  {d.label}
                </span>
              </div>
              <div className="mt-1 flex items-baseline gap-1.5">
                <span className="text-lg font-semibold tabular-nums text-ink-900 dark:text-ink-50">
                  {d.now === null ? "—" : d.now.toFixed(1)}
                </span>
                <span className="text-xs text-ink-400">%</span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums">
                <span
                  className={tone}
                  title={
                    belowMde
                      ? `관찰 범위 내 변동 — 검출 한계(±${threshold.toFixed(1)}pp, 80% 검정력) 미만이라 개선/악화 근거로 쓰지 않음`
                      : undefined
                  }
                >
                  {d.delta === null ? "pp —" : `${signed(d.delta, "pp")}`}
                  {belowMde ? " (한계 미만)" : ""}
                </span>
                <span className="text-ink-400 dark:text-ink-500">
                  상대 {d.relative === null ? "—" : signed(d.relative, "%")}
                </span>
              </div>
              {(() => {
                const meta = currentMeta[d.code];
                if (!meta || meta.denom <= 0) return null;
                const adjusted = isNEffValid(meta.denom, meta.nEff);
                const ci = autoCI95Pct(meta.count, meta.denom, meta.nEff);
                const low = meta.denom < LOW_SAMPLE_N;
                const title = adjusted
                  ? `표본 n=${meta.denom} · n_eff=${Number(meta.nEff).toFixed(1)} · 95% CI (${ci.methodLabel}) · 질문-군집 보정(DEFF) 반영`
                  : `표본 n=${meta.denom} · 95% CI (${ci.methodLabel})`;
                return (
                  <div
                    className={`mt-1 text-[10px] tabular-nums ${low ? "text-amber-700" : "text-ink-400"}`}
                    title={title}
                  >
                    {low ? "⚠ " : ""}n={meta.denom} · CI [{ci.low.toFixed(1)}, {ci.high.toFixed(1)}]
                  </div>
                );
              })()}
            </div>
          );
        })}
      </div>
      ) : null}
    </div>
  );
}
