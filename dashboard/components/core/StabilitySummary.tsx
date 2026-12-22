import { Card } from "@/components/primitives/Card";
import type { StabilityDigest as StabilityDigestType } from "@/types";

export type StabilityDigest = StabilityDigestType;

function count(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function percent(value: number): string {
  const percentage = Math.round(value * 1000) / 10;
  return Number.isInteger(percentage)
    ? `${percentage.toFixed(0)}%`
    : `${percentage.toFixed(1)}%`;
}

function StatusCount({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: "stable" | "mixed" | "variable";
}) {
  const palette = {
    stable: "text-teal-700 dark:text-teal-300",
    mixed: "text-amber-700 dark:text-amber-300",
    variable: "text-rose-700 dark:text-rose-300",
  }[tone];

  return (
    <div className="rounded-xl border border-ink-100 bg-ink-50/70 px-3 py-2.5 dark:border-ink-700 dark:bg-ink-900/50">
      <dt className="text-[10px] text-ink-500 dark:text-ink-400">{label}</dt>
      <dd className={`mt-0.5 text-lg font-semibold tabular-nums ${palette}`}>{value}</dd>
    </div>
  );
}

export function StabilitySummary({ digest }: { digest?: StabilityDigest | null }) {
  if (!digest) return null;

  const promptGroups = count(digest.prompt_group_count);
  const repeatGroups = count(digest.repeat_group_count);
  const measuredGroups = count(digest.measured_group_count);
  const unmeasurableGroups = count(digest.repeated_unmeasurable_group_count);
  const stableGroups = count(digest.stable_group_count);
  const mixedGroups = count(digest.mixed_group_count);
  const variableGroups = count(digest.variable_group_count);
  const repeatedFailures = count(digest.success_patterns?.repeated_failure);
  const fragileSuccesses = count(digest.success_patterns?.fragile_success);
  const agreement = digest.engine_agreement?.agreement;
  const agreementStatus = digest.engine_agreement?.status ?? "no_data";
  const candidatePrompts = count(digest.engine_agreement?.candidate_prompt_count);
  const comparablePrompts = count(digest.engine_agreement?.comparable_prompt_count);
  const comparableRuns = count(digest.engine_agreement?.comparable_prompt_run_groups);
  const engineCount = count(digest.engine_agreement?.engine_count);
  const candidateEngineCount = count(digest.engine_agreement?.candidate_engine_count);
  const conflictingCalls = count(digest.data_quality?.conflicting_call_count);
  const hasEngineAgreement =
    typeof agreement === "number" &&
    Number.isFinite(agreement) &&
    comparablePrompts > 0 &&
    engineCount >= 2;

  const repeatState =
    repeatGroups === 0
      ? "반복 미실행"
      : measuredGroups === 0
        ? "판정 보류"
        : `${measuredGroups}/${promptGroups || measuredGroups}개 측정`;

  return (
    <Card className="border border-ink-200 dark:border-ink-700" padding="md">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400">
            진단 결과 재현성
          </div>
          <h3 className="mt-1 text-sm font-semibold text-ink-900 dark:text-ink-50">
            동일 질문을 다시 물었을 때 같은 결론이 나오는가
          </h3>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold tabular-nums ${
            measuredGroups > 0
              ? "bg-accent-soft text-accent dark:bg-accent/15"
              : "bg-ink-100 text-ink-600 dark:bg-ink-800 dark:text-ink-300"
          }`}
        >
          {repeatState}
        </span>
      </div>

      {repeatGroups === 0 ? (
        <p className="mt-3 text-xs leading-relaxed text-ink-600 dark:text-ink-300">
          같은 질문을 반복 실행한 데이터가 없어 안정성을 아직 판단하지 않습니다.
        </p>
      ) : measuredGroups === 0 ? (
        <p className="mt-3 text-xs leading-relaxed text-ink-600 dark:text-ink-300">
          반복 데이터는 있지만 안정·혼합·변동을 판정하려면 동일 조건의 유효 응답이 3회 이상 필요합니다.
          2회 반복은 쌍 비교 참고치로만 남기며 정식 재현성 등급을 만들지 않습니다.
        </p>
      ) : (
        <>
          <p className="mt-3 text-xs text-ink-500 dark:text-ink-400">
            전체 {promptGroups}개 질문·엔진 조합 중 {measuredGroups}개를 3회 이상 비교했습니다.
          </p>
          {unmeasurableGroups > 0 ? (
            <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
              반복 실행했지만 유효 결과가 부족한 조합 {unmeasurableGroups}개는 판정에서 보류했습니다.
            </p>
          ) : null}
          <dl className="mt-3 grid grid-cols-3 gap-2">
            <StatusCount label="안정적" value={stableGroups} tone="stable" />
            <StatusCount label="혼합" value={mixedGroups} tone="mixed" />
            <StatusCount label="변동 큼" value={variableGroups} tone="variable" />
          </dl>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <div className="rounded-xl bg-rose-50/70 px-3 py-2.5 dark:bg-rose-900/15">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs font-medium text-rose-900 dark:text-rose-200">
                  반복해서 재현된 실패
                </span>
                <span className="text-base font-semibold tabular-nums text-rose-700 dark:text-rose-300">
                  {repeatedFailures}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-rose-700 dark:text-rose-300">
                낮은 성과가 일관돼 개선 우선순위로 보기 좋은 질문
              </p>
            </div>
            <div className="rounded-xl bg-amber-50/70 px-3 py-2.5 dark:bg-amber-900/15">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs font-medium text-amber-900 dark:text-amber-200">
                  취약한 성공
                </span>
                <span className="text-base font-semibold tabular-nums text-amber-700 dark:text-amber-300">
                  {fragileSuccesses}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-300">
                성과는 높지만 실행마다 결과가 흔들리는 질문
              </p>
            </div>
          </div>
        </>
      )}

      <div className="mt-3 border-t border-ink-100 pt-3 text-xs dark:border-ink-700">
        <span className="font-medium text-ink-700 dark:text-ink-200">엔진 간 합의</span>
        {hasEngineAgreement ? (
          <span className="ml-2 text-ink-600 dark:text-ink-300">
            <strong className="font-semibold tabular-nums text-ink-900 dark:text-ink-50">
              {percent(agreement)}
            </strong>
            {" · "}비교 포함 엔진 {engineCount}개 · 질문별 2개 이상 · 질문{" "}
            {comparablePrompts}/{candidatePrompts || comparablePrompts}개
            {comparableRuns > 0 ? ` (${comparableRuns}개 비교 가능 실행)` : ""}
          </span>
        ) : agreementStatus === "single_engine_only" || candidateEngineCount < 2 ? (
          <span className="ml-2 text-ink-500 dark:text-ink-400">
            다중 엔진 측정 미실행
          </span>
        ) : agreementStatus === "common_calls_unmeasurable" ? (
          <span className="ml-2 text-amber-700 dark:text-amber-300">
            비교 가능한 실행은 있으나 판정 가능한 결과가 부족함 (0/{candidatePrompts}개 질문)
          </span>
        ) : (
          <span className="ml-2 text-ink-500 dark:text-ink-400">
            비교 가능한 질문 없음 (0/{candidatePrompts}개 질문)
          </span>
        )}
      </div>
      {conflictingCalls > 0 ? (
        <p className="mt-2 text-[11px] text-rose-700 dark:text-rose-300">
          동일 call key의 상충 데이터 {conflictingCalls}건은 안정성 계산에서 제외했습니다.
        </p>
      ) : null}
    </Card>
  );
}
