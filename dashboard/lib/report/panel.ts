import path from "node:path";
import { z } from "zod";
import { brandsRoots } from "../paths";
import { readArtifactText } from "../runs/artifacts";
import type { BrandData } from "./data";
import type { Snapshot, SnapshotCard } from "./history";
import type { CategoryCard } from "@/types";

// ── 레퍼런스 패널 DiD (엔진 드리프트 차감) — pipeline/panel.py 산출물 소비 ──
// 고객 오딧은 통제군 없는 전후 비교. 아무 조치도 하지 않은 비고객 패널의 같은
// 기간 변화(Δ_panel)를 빼서 엔진 자체 변동을 통제한다:
//   보정 델타 = Δ_브랜드 − Δ_패널,  Var = Var(Δ_브랜드) + Var(Δ_패널)  (보수적 합산)
// 수식은 pipeline/panel.py:panel_adjusted_delta 와 동일 — 변경 시 동기화.

const Z95 = 1.959964;

const num = z.preprocess((v) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}, z.number());

const PanelMetricSchema = z.object({
  n_brands: num,
  delta_pp: num,
  se_pp: num.optional().default(0),
  var_pp2: num,
  ci_low_pp: num.optional().default(0),
  ci_high_pp: num.optional().default(0),
  label: z.string().optional().default(""),
  category_code: z.string().optional().default(""),
});
export type PanelMetric = z.infer<typeof PanelMetricSchema>;

const PanelWindowSchema = z.object({
  window_id: z.string(),
  t0_date: z.string().nullable().optional().default(null),
  t1_date: z.string().nullable().optional().default(null),
  model_t0: z.string().optional().default(""),
  model_t1: z.string().optional().default(""),
  valid: z.boolean().default(false),
  invalid_reason: z.string().nullable().optional().default(null),
  metrics: z.record(PanelMetricSchema).optional().default({}),
});
export type PanelWindow = z.infer<typeof PanelWindowSchema>;

const PanelDriftSchema = z.object({
  schema_version: z.string().optional().default(""),
  protocol_version: z.string().optional().default(""),
  panel_name: z.string().optional().default(""),
  generated_at: z.string().optional().default(""),
  windows: z.array(PanelWindowSchema).default([]),
});
export type PanelDrift = z.infer<typeof PanelDriftSchema>;

// brands/_panel/panel_drift.json — pipeline/panel.py 기본 출력 위치.
export async function loadPanelDrift(): Promise<PanelDrift | null> {
  for (const root of brandsRoots()) {
    const p = path.join(root, "_panel", "panel_drift.json");
    try {
      const raw = await readArtifactText(p);
      if (!raw) continue;
      const parsed = PanelDriftSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // try next root
    }
  }
  return null;
}

// ── 윈도우 커버리지 판정 ──────────────────────────────────────────────────
// 유효(valid=true, 동일 모델) 윈도우가 [직전 회차, 현재 회차] 구간을 덮고
// (하루 슬랙 허용), 오딧 모델과 패널 모델이 일치할 때만 보정을 적용한다.
const DAY_MS = 24 * 60 * 60 * 1000;
const COVER_SLACK_MS = 1 * DAY_MS;

function dateMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

// "claude-sonnet-4-5-20250929" ↔ "claude-sonnet-4-5" 같은 날짜-suffix 차이는 동일 모델.
function normalizeModel(m: string): string {
  return m.trim().toLowerCase().replace(/-\d{8}$/, "");
}

function modelMatches(auditModel: string | null | undefined, win: PanelWindow): boolean {
  if (!auditModel) return false; // 모델 미상이면 보정하지 않는다 (정직 폴백)
  const a = normalizeModel(auditModel);
  const w = normalizeModel(win.model_t1 || win.model_t0);
  return Boolean(a) && Boolean(w) && (a === w || a.startsWith(w) || w.startsWith(a));
}

export function findCoveringWindow(
  drift: PanelDrift,
  prevMs: number,
  curMs: number,
  auditModel: string | null | undefined,
): PanelWindow | null {
  const candidates = drift.windows.filter((w) => {
    if (!w.valid || Object.keys(w.metrics).length === 0) return false;
    if (!modelMatches(auditModel, w)) return false;
    const t0 = dateMs(w.t0_date);
    const t1 = dateMs(w.t1_date);
    if (t0 === null || t1 === null) return false;
    return t0 <= prevMs + COVER_SLACK_MS && t1 + DAY_MS + COVER_SLACK_MS >= curMs;
  });
  if (candidates.length === 0) return null;
  // 여러 개면 가장 짧은(=비교 구간에 가장 밀착한) 윈도우.
  candidates.sort((a, b) => {
    const spanA = (dateMs(a.t1_date) ?? 0) - (dateMs(a.t0_date) ?? 0);
    const spanB = (dateMs(b.t1_date) ?? 0) - (dateMs(b.t0_date) ?? 0);
    return spanA - spanB;
  });
  return candidates[0];
}

// ── 분산 전파 ─────────────────────────────────────────────────────────────
// 각 시점 비율 분산 = p̃(1−p̃)/n_eff (질문-군집 유효표본). p∈{0,1} 은
// Agresti-Coull p̃=(x+1)/(n+2) 하한 보정. pipeline/panel.py:_var_of_rate 동일.
function varOfRatePp2(count: number, denom: number, nEff: number | null): number {
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  const ne = nEff && Number.isFinite(nEff) && nEff > 0 && nEff <= denom ? nEff : denom;
  let p = Math.max(0, Math.min(count, denom)) / denom;
  if (p <= 0 || p >= 1) p = (p * denom + 1) / (denom + 2);
  return ((p * (1 - p)) / ne) * 10000; // pp² 단위
}

// CoreCards 와 동일한 표시축(보정/원시) 선택 규칙.
function currentSide(card: CategoryCard): { value: number; count: number; denom: number; nEff: number | null } {
  const excluded = (card.clarification_count || 0) + (card.off_topic_count || 0);
  const hasCorrection = card.effective_denom > 0 && excluded > 0;
  if (hasCorrection) {
    return {
      value: card.effective_primary_value,
      count: card.effective_primary_count,
      denom: card.effective_denom,
      nEff: card.effective_n_eff ?? null,
    };
  }
  return {
    value: card.primary_metric_value,
    count: card.primary_metric_count,
    denom: card.primary_metric_denom || card.total_rows,
    nEff: card.primary_metric_n_eff ?? null,
  };
}

// 직전 회차 스냅샷 카드 — CoreCards.prevValue 와 동일한 값 선택.
// 구 스냅샷엔 분모/n_eff 가 없을 수 있음 → 현재 회차 분모로 폴백(설계 동일 가정, 문서화).
function previousSide(
  prev: SnapshotCard,
  fallbackDenom: number,
): { value: number; count: number; denom: number; nEff: number | null } {
  if (prev.effective_denom > 0) {
    return {
      value: prev.effective_primary_value,
      count: prev.effective_primary_count,
      denom: prev.effective_denom,
      nEff: prev.effective_n_eff,
    };
  }
  const denom = prev.primary_metric_denom || fallbackDenom;
  return {
    value: prev.primary_metric_value,
    count: prev.primary_metric_count,
    denom,
    nEff: prev.primary_metric_n_eff,
  };
}

// category_code → pipeline/panel.py METRICS 키
const METRIC_BY_CODE: Record<string, string> = {
  NEUTRAL: "NEUTRAL_mention",
  COMP_ONLY: "COMP_ONLY_exposure",
  H2H: "H2H_win",
  BRAND_ONLY: "BRAND_ONLY_positive",
};

export interface PanelAdjustmentItem {
  code: string;
  rawDeltaPp: number;       // 관측 전후 델타 (보정 전)
  panelDeltaPp: number;     // 같은 구간 패널 드리프트
  panelBrands: number;
  adjustedPp: number;       // 보정 델타 = raw − panel
  sePp: number;
  ciLowPp: number;
  ciHighPp: number;
  significant: boolean;     // CI 가 0 을 제외하는가
}

export interface PanelAdjustment {
  // adjusted: 유효 패널이 구간을 덮음 / no_panel: 전후 비교는 있으나 패널 없음
  // no_previous: 비교할 직전 회차 자체가 없음
  status: "adjusted" | "no_panel" | "no_previous";
  windowId?: string;
  panelName?: string;
  t0Date?: string | null;
  t1Date?: string | null;
  model?: string;
  items: PanelAdjustmentItem[];
}

// pipeline/panel.py:panel_adjusted_delta 와 동일 수식 (pp 단위).
export function computePanelAdjustedDelta(
  rawDeltaPp: number,
  brandVarPp2: number,
  panel: Pick<PanelMetric, "delta_pp" | "var_pp2">,
): { adjustedPp: number; sePp: number; ciLowPp: number; ciHighPp: number } {
  const adjusted = rawDeltaPp - panel.delta_pp;
  const se = Math.sqrt(Math.max(0, brandVarPp2 + panel.var_pp2));
  return {
    adjustedPp: adjusted,
    sePp: se,
    ciLowPp: adjusted - Z95 * se,
    ciHighPp: adjusted + Z95 * se,
  };
}

export async function buildPanelAdjustment(
  data: BrandData,
  previous: Snapshot | null,
): Promise<PanelAdjustment> {
  if (!previous) return { status: "no_previous", items: [] };

  const drift = await loadPanelDrift();
  const prevMs =
    dateMs(previous.audit_metadata?.audit_end) ??
    dateMs(
      `${previous.timestamp.slice(0, 4)}-${previous.timestamp.slice(4, 6)}-${previous.timestamp.slice(6, 8)}`,
    );
  const curMs = dateMs(data.auditMetadata?.audit_end) ?? data.mtime;
  const model = data.auditMetadata?.model || null;

  const win =
    drift && prevMs !== null && curMs !== null
      ? findCoveringWindow(drift, prevMs, curMs, model)
      : null;
  if (!win) return { status: "no_panel", items: [] };

  const prevByCode = Object.fromEntries(
    (previous.category_cards ?? []).map((c) => [c.category_code, c]),
  ) as Record<string, SnapshotCard>;

  const items: PanelAdjustmentItem[] = [];
  for (const card of data.categoryCards) {
    const metricId = METRIC_BY_CODE[card.category_code];
    const panelMetric = metricId ? win.metrics[metricId] : undefined;
    const prev = prevByCode[card.category_code];
    if (!panelMetric || !prev) continue;

    const cur = currentSide(card);
    const prv = previousSide(prev, cur.denom);
    const prevValue = prv.denom > 0 ? prv.value : prev.effective_primary_value || prev.primary_metric_value;
    const rawDeltaPp = cur.value - prevValue;
    const brandVarPp2 =
      varOfRatePp2(cur.count, cur.denom, cur.nEff) + varOfRatePp2(prv.count, prv.denom, prv.nEff);
    const adj = computePanelAdjustedDelta(rawDeltaPp, brandVarPp2, panelMetric);
    items.push({
      code: card.category_code,
      rawDeltaPp,
      panelDeltaPp: panelMetric.delta_pp,
      panelBrands: panelMetric.n_brands,
      ...adj,
      significant: adj.ciLowPp > 0 || adj.ciHighPp < 0,
    });
  }

  if (items.length === 0) return { status: "no_panel", items: [] };
  return {
    status: "adjusted",
    windowId: win.window_id,
    panelName: drift?.panel_name,
    t0Date: win.t0_date,
    t1Date: win.t1_date,
    model: win.model_t1 || win.model_t0,
    items,
  };
}
