// Wilson 95% 신뢰구간 — 이항 비율의 표준 신뢰구간. n 작을 때도 안정적.
// Wilson E. B. (1927). JASA, 22(158). z=1.96 (95% 신뢰수준).
export interface WilsonCI {
  point: number;   // 점추정치 (0..1)
  low: number;     // 95% CI 하한 (0..1)
  high: number;    // 95% CI 상한 (0..1)
  n: number;
  successes: number;
  hasData: boolean;
}

const Z_95 = 1.96;

export function wilsonCI95(successes: number, n: number): WilsonCI {
  if (!Number.isFinite(n) || n <= 0) {
    return { point: 0, low: 0, high: 1, n: 0, successes: 0, hasData: false };
  }
  const k = Math.max(0, Math.min(successes, n));
  const p = k / n;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (Z_95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    point: p,
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
    n,
    successes: k,
    hasData: true,
  };
}

// 퍼센트 형식 (0..100) → Wilson CI도 0..100 스케일로 반환.
export interface WilsonCIPct {
  point: number;
  low: number;
  high: number;
  n: number;
  successes: number;
  hasData: boolean;
}

export function wilsonCI95Pct(successes: number, n: number): WilsonCIPct {
  const ci = wilsonCI95(successes, n);
  return {
    point: ci.point * 100,
    low: ci.low * 100,
    high: ci.high * 100,
    n: ci.n,
    successes: ci.successes,
    hasData: ci.hasData,
  };
}

// ── 질문-군집 보정 Wilson (DEFF) ──────────────────────────────────────────
// 분모 n 이 질문(프롬프트)×반복 행이면 같은 질문의 반복 응답끼리 상관되어 iid 가정이
// 깨진다. 연구 레이어(src/research/landscape/stats.py:icc_deff)가 산출한
// n_eff = n / DEFF (DEFF = 1 + (m̄−1)·ICC) 로 Wilson CI 를 계산해 구간을 넓힌다.
// 점추정 p 는 그대로 두고 표본 크기만 n_eff 로 치환 (successes_eff = p·n_eff).
// n_eff 가 없거나(구 데이터) 유효하지 않으면 n 으로 폴백해 기존 렌더를 유지한다.
export function isNEffValid(n: number, nEff?: number | null): nEff is number {
  return (
    typeof nEff === "number" &&
    Number.isFinite(nEff) &&
    nEff > 0 &&
    Number.isFinite(n) &&
    n > 0 &&
    nEff <= n
  );
}

export function wilsonEff(successes: number, n: number, nEff?: number | null): WilsonCI {
  if (!isNEffValid(n, nEff)) return wilsonCI95(successes, n);
  const p = Math.max(0, Math.min(successes, n)) / n;
  return wilsonCI95(p * nEff, nEff);
}

export function wilsonEff95Pct(successes: number, n: number, nEff?: number | null): WilsonCIPct {
  const ci = wilsonEff(successes, n, nEff);
  return {
    point: ci.point * 100,
    low: ci.low * 100,
    high: ci.high * 100,
    n: ci.n,
    successes: ci.successes,
    hasData: ci.hasData,
  };
}

// ── Jeffreys 95% CI (희귀 결과용) ─────────────────────────────────────────
// 성공 수 k<5 또는 p̂<5% 인 희귀 결과에서는 Wilson 의 소표본 커버리지가 깨진다
// (undercoverage). Jeffreys 구간 = Beta(k+0.5, n−k+0.5) 의 2.5/97.5% 분위수
// (k=0 이면 하한 0, k=n 이면 상한 1) — 희귀 비율에서 커버리지가 더 정확.
// Beta 분위수는 외부 의존성 없이 정규화 불완전 베타함수(Lentz 연속분수,
// Numerical Recipes `betacf`) + 이분법으로 계산한다.
// 검증: scratchpad 스팟체크 — Beta(½,½) 닫힌형 sin²(πq/2), Beta(1,b)/Beta(a,1)
// 닫힌형, 심프슨 수치적분 대조 모두 1e-9 이내 일치 (pipeline 검증 스크립트와 동일 알고리즘).

export const RARE_MIN_SUCCESSES = 5;
export const RARE_MIN_P = 0.05;

/** 희귀 결과 판정 — 리포트/대시보드 공통 기준: k<5 또는 p̂<5%. */
export function isRareOutcome(successes: number, n: number): boolean {
  if (!Number.isFinite(n) || n <= 0) return false;
  const k = Math.max(0, Math.min(successes, n));
  return k < RARE_MIN_SUCCESSES || k / n < RARE_MIN_P;
}

// ln Γ(x) — Lanczos 근사 (g=7, n=9). |오차| < 1e-13 (x>0).
const LANCZOS_G = 7;
const LANCZOS_C = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function logGamma(x: number): number {
  if (x < 0.5) {
    // 반사 공식
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let a = LANCZOS_C[0];
  const t = z + LANCZOS_G + 0.5;
  for (let i = 1; i < LANCZOS_C.length; i++) a += LANCZOS_C[i] / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

// 연속분수 (Numerical Recipes betacf) — I_x(a,b) 의 core.
function betacf(a: number, b: number, x: number): number {
  const MAXIT = 300;
  const EPS = 3e-15;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** 정규화 불완전 베타함수 I_x(a,b) — Beta(a,b) 의 CDF. */
export function regIncBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnBt =
    logGamma(a + b) - logGamma(a) - logGamma(b) +
    a * Math.log(x) + b * Math.log(1 - x);
  const bt = Math.exp(lnBt);
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Beta(a,b) 분위수 — CDF 이분법 역산 (단조이므로 안정). */
export function betaQuantile(q: number, a: number, b: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (regIncBeta(a, b, mid) < q) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-12) break;
  }
  return (lo + hi) / 2;
}

/** Jeffreys 95% CI — k, n 은 비정수(n_eff 스케일) 허용. */
export function jeffreysCI95(successes: number, n: number): WilsonCI {
  if (!Number.isFinite(n) || n <= 0) {
    return { point: 0, low: 0, high: 1, n: 0, successes: 0, hasData: false };
  }
  const k = Math.max(0, Math.min(successes, n));
  const p = k / n;
  const a = k + 0.5;
  const b = n - k + 0.5;
  const low = k <= 1e-9 ? 0 : betaQuantile(0.025, a, b);
  const high = k >= n - 1e-9 ? 1 : betaQuantile(0.975, a, b);
  return { point: p, low, high, n, successes: k, hasData: true };
}

/** Jeffreys + 군집 보정 — 점추정 p 유지, 표본만 n_eff 로 치환. */
export function jeffreysEff(successes: number, n: number, nEff?: number | null): WilsonCI {
  if (!isNEffValid(n, nEff)) return jeffreysCI95(successes, n);
  const p = Math.max(0, Math.min(successes, n)) / n;
  return jeffreysCI95(p * nEff, nEff);
}

export type CIMethod = "wilson" | "jeffreys";

export interface AutoCIPct extends WilsonCIPct {
  method: CIMethod;
  /** 툴팁용 방법 라벨 — 예: "Jeffreys, 군집 보정" */
  methodLabel: string;
}

// ── 자동 방법 선택 CI (리포트·대시보드 단일 독트린) ──────────────────────
// k≥5 이고 p̂≥5% → Wilson(n_eff), 희귀 결과(k<5 또는 p̂<5%) → Jeffreys(n_eff).
// 납품 리포트 md 의 CI 도 동일 규칙 — 변경 시 리포트 재산출 필요.
export function autoCI95Pct(successes: number, n: number, nEff?: number | null): AutoCIPct {
  const rare = isRareOutcome(successes, n);
  const ci = rare ? jeffreysEff(successes, n, nEff) : wilsonEff(successes, n, nEff);
  const adjusted = isNEffValid(n, nEff);
  const method: CIMethod = rare ? "jeffreys" : "wilson";
  const base = method === "jeffreys" ? "Jeffreys" : "Wilson";
  return {
    point: ci.point * 100,
    low: ci.low * 100,
    high: ci.high * 100,
    n: ci.n,
    successes: ci.successes,
    hasData: ci.hasData,
    method,
    methodLabel: adjusted ? `${base}, 군집 보정` : `${base}, 군집 보정 전`,
  };
}

// ── 검출 한계 (MDE, 80% 검정력) ───────────────────────────────────────────
// pipeline/power.py:mde_proportion 과 동일 수식 — 변경 시 동기화.
// 전후 비교(각 시점 유효표본 n_eff)에서 α=0.05 양측·검정력 80% 로 검출 가능한
// 최소 |Δp|. 정규 근사: MDE = (z_{0.975}+z_{0.80})·√(2·p̃(1−p̃)/n_eff).
// p0∈{0,1} 이면 Agresti-Coull 식 p̃=(x+1)/(n+2) 하한 보정 (0-분산 착시 방지).
const Z_POWER_80 = 0.841621;

export interface MdeSensitivityPoint {
  icc: number;    // 가정한 ICC
  mdePp: number;  // 그 ICC 하에서의 MDE (%p)
}

export interface MdeResult {
  mdePp: number;          // 검출 가능한 최소 변화 (%p)
  nEffUsed: number;
  smallSample: boolean;   // n_eff < 15 — 정규근사 낙관 가능
  hasData: boolean;
  /** 희귀 결과(k<5 또는 p̂<5%)에서는 ANOVA ICC 추정이 0 으로 붕괴(DEFF→1.0)해
   * 군집 상관이 실제로 있어도 잡지 못한다 → 이 MDE 는 하한("≥ ±X.Xpp")으로
   * 표기해야 정직하다. */
  lowerBound: boolean;
  /** 가정 ICC(0.1/0.3) 민감도 — 군집 수(k)를 알 때만 계산 (아니면 null). */
  sensitivity: MdeSensitivityPoint[] | null;
}

function mdeAt(p: number, nEff: number): number {
  const se = Math.sqrt((2 * p * (1 - p)) / nEff);
  return (Z_95 + Z_POWER_80) * se * 100;
}

export function mde80Pct(
  successes: number,
  n: number,
  nEff?: number | null,
  clusters?: number | null,
): MdeResult {
  if (!Number.isFinite(n) || n <= 0) {
    return {
      mdePp: 0, nEffUsed: 0, smallSample: true, hasData: false,
      lowerBound: false, sensitivity: null,
    };
  }
  const ne = isNEffValid(n, nEff) ? nEff : n;
  let p = Math.max(0, Math.min(successes, n)) / n;
  if (p <= 0 || p >= 1) {
    p = (p * n + 1) / (n + 2);
  }
  // 가정 ICC 민감도: n_eff(icc) = n / (1 + (m̄−1)·icc), m̄ = n/군집수
  let sensitivity: MdeSensitivityPoint[] | null = null;
  if (
    typeof clusters === "number" && Number.isFinite(clusters) &&
    clusters >= 2 && n / clusters > 1
  ) {
    const mBar = n / clusters;
    sensitivity = [0.1, 0.3].map((icc) => ({
      icc,
      mdePp: mdeAt(p, n / (1 + (mBar - 1) * icc)),
    }));
  }
  return {
    mdePp: mdeAt(p, ne),
    nEffUsed: ne,
    smallSample: ne < 15,
    hasData: true,
    lowerBound: isRareOutcome(successes, n),
    sensitivity,
  };
}

// "6.7% · 95% CI [1.1, 21.4]" 형식.
export function formatCIPct(ci: WilsonCIPct, fractionDigits = 1): string {
  if (!ci.hasData) return "-";
  const p = ci.point.toFixed(fractionDigits);
  const lo = ci.low.toFixed(fractionDigits);
  const hi = ci.high.toFixed(fractionDigits);
  return `${p}% · 95% CI [${lo}, ${hi}]`;
}
