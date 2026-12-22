import { CATEGORY_LABELS, SENTIMENT_COLORS } from "@/lib/constants";
import { Card } from "@/components/primitives/Card";
import { Pill } from "@/components/primitives/Pill";
import { num, clampPct } from "@/lib/format";
import { PromptMetricsTrend, type MetricCard } from "@/components/prompts/PromptMetricsTrend";
import type { PromptTrendPoint } from "@/lib/trends/prompt";
import { mentionGuardrail } from "@/lib/prompts/metrics";
import type { ByPrompt } from "@/types";

export function PromptDetail({
  prompt,
  metrics,
  trends,
  defaultKey,
  promptTextChangeRunId,
}: {
  prompt: ByPrompt;
  metrics: MetricCard[];
  trends: Record<string, PromptTrendPoint[]>;
  defaultKey: string;
  promptTextChangeRunId?: string | null;
}) {
  const sentTotal = prompt.positive_count + prompt.neutral_count + prompt.negative_count;
  const isH2H = prompt.category_code === "H2H";
  const isCompOnly = prompt.category_code === "COMP_ONLY";
  const isBrandOnly = prompt.category_code === "BRAND_ONLY";

  const guardrail = mentionGuardrail(prompt);
  const insufficientCount = prompt.insufficient_info_count ?? 0;
  const insufficientRate = prompt.runs > 0 ? (insufficientCount / prompt.runs) * 100 : 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone="muted" size="xs">
          {CATEGORY_LABELS[prompt.category_code] || prompt.category}
        </Pill>
        {prompt.target_competitor ? (
          <Pill tone="warn" size="xs">vs {prompt.target_competitor}</Pill>
        ) : null}
        <span className="text-xs text-ink-500 dark:text-ink-400 tabular-nums">
          · {num(prompt.runs)}회 반복
        </span>
        {promptTextChangeRunId ? (
          <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
            이 시점에 질문 문구가 변경되었습니다
          </span>
        ) : null}
      </div>

      <PromptMetricsTrend metrics={metrics} trends={trends} defaultKey={defaultKey} />

      {isH2H ? (
        <Card padding="md">
          <div className="text-[11px] uppercase tracking-wider text-ink-500 dark:text-ink-400">
            직접 비교 결과 (승 / 무 / 패)
          </div>
          <div className="mt-2 flex items-center gap-3 text-sm tabular-nums">
            <span className="text-teal-600 dark:text-teal-400">승 {num(prompt.wins)}</span>
            <span className="text-ink-500 dark:text-ink-400">무 {num(prompt.draws)}</span>
            <span className="text-rose-600 dark:text-rose-400">패 {num(prompt.losses)}</span>
          </div>
        </Card>
      ) : null}

      {isCompOnly ? (
        <Card padding="md">
          <div className="text-[11px] uppercase tracking-wider text-ink-500 dark:text-ink-400">
            경쟁사 대안 탐색 결과
          </div>
          <div className="mt-2 flex items-center gap-3 text-sm tabular-nums">
            <span className="text-teal-600 dark:text-teal-400">
              대안으로 등장 {num(prompt.surfaced_count)}
            </span>
            <span className="text-ink-500 dark:text-ink-400">공동 언급 {num(prompt.co_mentioned_count ?? 0)}</span>
            <span className="text-rose-600 dark:text-rose-400">대안으로 안 나옴 {num(prompt.not_surfaced_count)}</span>
          </div>
        </Card>
      ) : null}

      {isBrandOnly ? (
        <Card padding="md">
          {/* 언급률 가드레일 — 직접 지목 질문이라 언급은 당연(≈100%). 깨지면 인지 실패 알람. */}
          {guardrail.broken ? (
            <p className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-700 dark:bg-rose-900/30 dark:text-rose-200">
              🔴 {num(guardrail.n)}회 중 {num(guardrail.count)}회만 우리를 언급했습니다 — AI가 우리를 다른 것과 혼동했거나 못 알아봤을 수 있습니다.
            </p>
          ) : (
            <p className="mb-3 text-[11px] leading-relaxed text-ink-400 dark:text-ink-500">
              이 질문은 우리를 직접 지목합니다 → 언급은 당연합니다 ({num(guardrail.count)}/{num(guardrail.n)}회). 그래서 여기선 “좋게·제대로 답하느냐”(긍정률)를 핵심으로 봅니다.
            </p>
          )}
          <div className="text-[11px] uppercase tracking-wider text-ink-500 dark:text-ink-400">
            감성 분포 ({num(sentTotal)}건)
          </div>
          {sentTotal > 0 ? (
            <div className="mt-2 flex h-2.5 overflow-hidden rounded-full">
              <div
                style={{
                  width: `${clampPct((prompt.positive_count / sentTotal) * 100)}%`,
                  background: SENTIMENT_COLORS.positive,
                }}
              />
              <div
                style={{
                  width: `${clampPct((prompt.neutral_count / sentTotal) * 100)}%`,
                  background: SENTIMENT_COLORS.neutral,
                }}
              />
              <div
                style={{
                  width: `${clampPct((prompt.negative_count / sentTotal) * 100)}%`,
                  background: SENTIMENT_COLORS.negative,
                }}
              />
            </div>
          ) : (
            <div className="mt-2 text-xs text-ink-400 dark:text-ink-500">데이터 없음</div>
          )}
          <div className="mt-2 flex justify-between text-[11px] tabular-nums text-ink-500 dark:text-ink-400">
            <span className="text-teal-600 dark:text-teal-400">긍정 {num(prompt.positive_count)}</span>
            <span>중립 {num(prompt.neutral_count)}</span>
            <span className="text-rose-600 dark:text-rose-400">부정 {num(prompt.negative_count)}</span>
          </div>
        </Card>
      ) : null}

      {insufficientCount > 0 ? (
        <Card padding="md" className="border-amber-300 dark:border-amber-700">
          <div className="text-[11px] uppercase tracking-wider text-amber-700 dark:text-amber-300">
            정보 부족
          </div>
          <p className="mt-1 text-sm leading-relaxed text-ink-700 dark:text-ink-200">
            AI가 이 질문에서 “정보가 부족하다”며 답을 못 한 비율{" "}
            <span className="font-semibold tabular-nums">{insufficientRate.toFixed(0)}%</span>{" "}
            ({num(insufficientCount)}/{num(prompt.runs)}회) — 높을수록 AI에 우리 정보·콘텐츠가
            부족하다는 신호입니다.
          </p>
        </Card>
      ) : null}

    </div>
  );
}
