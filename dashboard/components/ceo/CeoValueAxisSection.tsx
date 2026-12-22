import { Gem } from "lucide-react";
import type { CeoAxisAppeal } from "@/lib/ceo-home/contracts";

/**
 * 앞으로 할 일(plan) — "왜 이 작업들인가"의 근거 한 컷.
 * 축별 어필 정도(중립 추천률)를 바로, 관측 미달 축은 숫자 대신 "측정 중"으로.
 * 스토리 한 줄이 강한 가치와 비어 있는 가치를 잇고, 아래 발행 계획의 이유가 된다.
 */
export function CeoValueAxisSection({ axes }: { axes: CeoAxisAppeal[] | null }) {
  if (!axes || axes.length === 0) return null;

  const measured = axes.filter((axis) => axis.rate !== null);
  const strongest = measured[0];
  const weakest = [...measured].reverse().find((axis) => axis.weak) ?? measured.at(-1);
  const story =
    strongest && weakest && strongest !== weakest
      ? `'${strongest.label}' 가치는 AI가 알아주고 있지만, '${weakest.label}'는 아직 전달되지 않았습니다. 아래 발행 계획은 이 공백을 메우는 데 집중합니다.`
      : strongest
        ? `'${strongest.label}' 가치를 중심으로 AI 답변 속 위치를 넓혀가고 있습니다.`
        : "가치별 측정이 쌓이는 중입니다 — 다음 진단부터 이 자리에 가치별 성적이 표시됩니다.";
  const maxRate = Math.max(10, ...measured.map((axis) => axis.rate ?? 0));

  return (
    <section>
      <h3 className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-ink-900 dark:text-ink-50">
        <Gem className="h-3.5 w-3.5 text-accent" /> 왜 이 작업들인가 — AI가
        알아주는 가치, 비어 있는 가치
      </h3>
      <p className="mb-3 text-[11px] leading-relaxed text-ink-500">{story}</p>
      <div className="rounded-2xl border border-hairline bg-surface px-4 py-3.5">
        <div className="grid gap-2">
          {axes.map((axis) => (
            <div key={axis.label} className="flex items-center gap-3">
              <span className="w-28 shrink-0 truncate text-[11px] font-medium text-ink-700 dark:text-ink-200">
                {axis.label}
                {axis.kind === "brand" ? (
                  <span className="ml-1 rounded bg-ink-100 px-1 py-0.5 text-[8px] font-semibold text-ink-500 dark:bg-ink-800 dark:text-ink-400">
                    우리 강점
                  </span>
                ) : null}
              </span>
              {axis.rate !== null ? (
                <>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
                    <span
                      className={`block h-full rounded-full ${axis.weak ? "bg-rose-400" : "bg-accent"}`}
                      style={{ width: `${Math.max(2, (axis.rate / maxRate) * 100)}%` }}
                    />
                  </span>
                  <span className="w-24 shrink-0 text-right text-[11px] tabular-nums text-ink-600 dark:text-ink-300">
                    <span className="font-bold text-ink-900 dark:text-ink-50">
                      {axis.rate.toFixed(0)}%
                    </span>{" "}
                    <span className="text-[10px] text-ink-400">
                      ({axis.count}/{axis.denom}회)
                    </span>
                  </span>
                </>
              ) : (
                <>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800" />
                  <span className="w-24 shrink-0 text-right text-[10px] text-ink-400">
                    측정 중
                  </span>
                </>
              )}
            </div>
          ))}
        </div>
        <p className="mt-2.5 text-[10px] leading-relaxed text-ink-400">
          브랜드 이름 없이 물었을 때 AI가 우리를 추천한 비율 — 가치 축별로 나눠 본
          결과입니다. 관측이 충분히 쌓이지 않은 축은 숫자 대신 &ldquo;측정
          중&rdquo;으로 표시합니다.
        </p>
      </div>
    </section>
  );
}
