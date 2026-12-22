import type { PanelAdjustment } from "@/lib/report/panel";

// 패널 보정 델타 스트립 (W2) — 전후 비교가 존재할 때:
//  * 유효 레퍼런스 패널이 비교 구간을 덮으면: 원시 델타 옆에 "패널 보정 델타
//    (엔진 드리프트 차감)" + 95% CI 를 병기 (DiD).
//  * 패널이 없으면: "패널 미보정 — 관측 전후 비교"를 정직하게 표기.
// 직전 회차가 아예 없으면 아무것도 렌더하지 않는다.

const CODE_LABELS: Record<string, string> = {
  NEUTRAL: "중립 언급률",
  BRAND_ONLY: "브랜드 긍정률",
  COMP_ONLY: "대안 노출률",
  H2H: "직접 비교 승률",
};

const DID_TOOLTIP =
  "차분의 차분(DiD): 아무 조치도 하지 않은 비고객 레퍼런스 패널을 같은 기간·같은 모델로 " +
  "재측정해 엔진 자체 변동(Δ패널)을 추정하고, 관측 델타에서 차감합니다. " +
  "보정 델타 = Δ브랜드 − Δ패널, 분산은 두 델타의 분산 합(보수적, 질문-군집 n_eff 기준). " +
  "CI가 0을 포함하면 엔진 변동과 구분되는 순효과라고 말할 수 없습니다.";

const NO_PANEL_TOOLTIP =
  "이 비교 구간을 덮는 동일-모델 레퍼런스 패널 측정이 없어 엔진 드리프트(모델 업데이트·" +
  "검색 변화)를 차감하지 못했습니다. 델타에는 엔진 자체 변동이 섞여 있을 수 있습니다. " +
  "패널 활성화 절차: pipeline/PANEL_README.md";

function signedPp(v: number): string {
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}pp`;
}

export function PanelDeltaStrip({ adjustment }: { adjustment: PanelAdjustment | null }) {
  if (!adjustment || adjustment.status === "no_previous") return null;

  if (adjustment.status === "no_panel") {
    return (
      <p
        className="px-1 text-[11px] text-ink-500 dark:text-ink-400"
        title={NO_PANEL_TOOLTIP}
      >
        <span className="font-medium text-amber-700 dark:text-amber-400">패널 미보정</span>
        {" — 관측 전후 비교입니다. 엔진 자체 변동(드리프트)이 델타에 섞여 있을 수 있습니다."}
      </p>
    );
  }

  const windowLabel = [adjustment.t0Date, adjustment.t1Date].filter(Boolean).join(" → ");
  return (
    <div className="rounded-xl border border-ink-200 bg-white px-5 py-4 dark:border-ink-800 dark:bg-ink-950/50">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400"
          title={DID_TOOLTIP}
        >
          패널 보정 델타 (엔진 드리프트 차감) ⓘ
        </span>
        <span className="text-[10px] text-ink-400 dark:text-ink-500">
          레퍼런스 패널 {adjustment.panelName || ""}
          {windowLabel ? ` · ${windowLabel}` : ""}
          {adjustment.model ? ` · ${adjustment.model}` : ""}
        </span>
      </div>
      <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {adjustment.items.map((item) => (
          <div
            key={item.code}
            className="rounded-md border border-ink-200 bg-ink-50 px-3 py-2 dark:border-ink-800 dark:bg-ink-900/40"
            title={
              `원시 델타 ${signedPp(item.rawDeltaPp)} − 패널 드리프트 ${signedPp(item.panelDeltaPp)}` +
              ` (패널 ${item.panelBrands}개 브랜드) = 보정 델타 ${signedPp(item.adjustedPp)}`
            }
          >
            <div className="text-[11px] font-medium text-ink-700 dark:text-ink-200">
              {CODE_LABELS[item.code] ?? item.code}
            </div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px] tabular-nums">
              <span className="text-ink-400 dark:text-ink-500">
                원시 {signedPp(item.rawDeltaPp)}
              </span>
              <span className="text-ink-400 dark:text-ink-500">
                패널 {signedPp(item.panelDeltaPp)}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[12px] tabular-nums">
              <span
                className={`font-semibold ${
                  item.significant
                    ? item.adjustedPp > 0
                      ? "text-teal-700 dark:text-teal-300"
                      : "text-rose-700 dark:text-rose-300"
                    : "text-ink-700 dark:text-ink-200"
                }`}
              >
                보정 {signedPp(item.adjustedPp)}
              </span>
              <span className="text-[10px] text-ink-400 dark:text-ink-500">
                95% CI [{item.ciLowPp.toFixed(1)}, {item.ciHighPp.toFixed(1)}]
              </span>
            </div>
            {!item.significant ? (
              <div className="mt-0.5 text-[10px] text-ink-400 dark:text-ink-500">
                CI가 0 포함 — 엔진 변동과 구분되는 순효과 아님
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
