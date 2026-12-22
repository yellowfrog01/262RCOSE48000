import Link from "next/link";
import { Card } from "@/components/primitives/Card";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { Pill } from "@/components/primitives/Pill";
import { SectionDelta, cardMdePp, type ComparableCategoryMetric } from "@/components/primitives/Delta";
import { num } from "@/lib/format";
import { SENTIMENT_COLORS } from "@/lib/constants";
import { SegmentBar } from "@/components/category/SegmentBar";
import { PromptTrendChart } from "@/components/prompts/PromptTrendChart";
import type { PromptTrendPoint } from "@/lib/trends/prompt";
import type { CategoryCard, SpotlightEntry } from "@/types";

const NEUTRAL_COLOR = "#d4d4d8"; // 중립 (회색 — 직접 비교 무승부와 동일)
const NORMAL_COLOR = "#14b8a6"; // 정상 응답 (민트)
const ABNORMAL_COLOR = "#d4d4d8"; // 정보부족·회피 (회색)

// 자사 인식 정확도 = 정보부족·회피 제외 정상응답률
export interface RecognitionAccuracy {
  value: number; // 0~100
  normal: number; // 정상 응답 수
  total: number; // 전체 직접 질문 응답 수
}

export function BrandOnlyDetail({
  brand,
  card,
  previousCard,
  previousLabel = null,
  recognition,
  recognitionTrend = [],
  positiveSpotlight = [],
  negativeSpotlight,
  trend = [],
  trendLabel = "긍정률",
}: {
  brand: string;
  card: CategoryCard | undefined;
  previousCard?: ComparableCategoryMetric;
  previousLabel?: string | null;
  recognition?: RecognitionAccuracy;
  recognitionTrend?: PromptTrendPoint[];
  positiveSpotlight?: SpotlightEntry[];
  negativeSpotlight: SpotlightEntry[];
  trend?: PromptTrendPoint[];
  trendLabel?: string;
}) {
  if (!card) {
    return (
      <Card padding="md">
        <p className="text-sm text-ink-500 dark:text-ink-400">브랜드 직접 질문 데이터 없음</p>
      </Card>
    );
  }

  const positive = card.primary_metric_value;
  const negative = card.secondary_metric_value;
  const neutral = Number(card.extra_metric_value || 0);
  const total = positive + negative + neutral;
  const posCount = card.primary_metric_count;
  const negCount = card.secondary_metric_count;
  const neuCount = Math.max(0, card.total_rows - posCount - negCount);

  return (
    <div className="space-y-4">
      <SectionDelta
        label="긍정 톤 비율 (회차 비교)"
        before={previousCard?.primary_metric_value}
        after={positive}
        previousLabel={previousLabel}
        mdePp={cardMdePp(card)}
        higherIsBetter
      />

      <div className="grid grid-cols-1 items-stretch gap-4 lg:min-h-[165px] lg:grid-cols-2">
        <Card padding="md" className="h-full">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">감성 분포</h4>
            <div className="flex items-center gap-3 text-[11px] text-ink-500 dark:text-ink-400">
              <LegendDot color={SENTIMENT_COLORS.positive} label="긍정" />
              <LegendDot color={NEUTRAL_COLOR} label="중립" />
              <LegendDot color={SENTIMENT_COLORS.negative} label="부정" />
            </div>
          </div>
          {total > 0 ? (
            <div className="mt-4 flex items-center gap-3">
              <div className="w-32 shrink-0">
                <div className="truncate text-[13px] font-medium text-ink-900 dark:text-ink-50">
                  긍정 비율
                </div>
                <div className="text-[10px] tabular-nums text-ink-400 dark:text-ink-500">
                  총 {num(card.total_rows)}건
                </div>
              </div>
              <div className="flex-1">
                <SegmentBar
                  segments={[
                    { label: "긍정", count: posCount, rate: positive, color: SENTIMENT_COLORS.positive, dark: false },
                    { label: "중립", count: neuCount, rate: neutral, color: NEUTRAL_COLOR, dark: true },
                    { label: "부정", count: negCount, rate: negative, color: SENTIMENT_COLORS.negative, dark: false },
                  ]}
                />
              </div>
            </div>
          ) : (
            <p className="mt-3 text-xs text-ink-500 dark:text-ink-400">언급 데이터 없음</p>
          )}
        </Card>

        {recognition && recognition.total > 0 ? (
          <RecognitionCard recognition={recognition} />
        ) : (
          <DataSlotPlaceholder
            title="자사 인식 정확도"
            message="직접 질문의 정상 응답 표본이 아직 없습니다. 데이터가 생겨도 이 카드 위치는 그대로 유지됩니다."
          />
        )}
      </div>

        <div className="grid grid-cols-1 gap-4 lg:h-[315px] lg:grid-cols-2">
            <PromptTrendChart
              points={trend}
              metricLabel={trendLabel}
              title="긍정률 추이"
              headingClassName="text-sm font-semibold text-ink-900 dark:text-ink-50"
              fill
            />
            <PromptTrendChart
              points={recognitionTrend}
              metricLabel="자사 인식 정확도"
              title="자사 인식 정확도 추이"
              headingClassName="text-sm font-semibold text-ink-900 dark:text-ink-50"
              fill
            />
        </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <SpotlightBlock
          brand={brand}
          title="긍정 비율이 높은 프롬프트"
          rows={positiveSpotlight}
          tone="strong"
          badgeLabel={(r) => `긍정 ${num(r.positive_count)}`}
          emptyMessage="긍정 언급이 기록된 프롬프트가 없습니다."
        />
        <SpotlightBlock
          brand={brand}
          title="부정 언급이 많은 프롬프트"
          rows={negativeSpotlight}
          tone="weak"
          badgeLabel={(r) => `부정 ${num(r.negative_count)}`}
          emptyMessage="부정 언급이 기록된 프롬프트가 없습니다."
        />
      </div>
    </div>
  );
}

function SpotlightBlock({
  brand,
  title,
  rows,
  tone,
  badgeLabel,
  emptyMessage,
}: {
  brand: string;
  title: string;
  rows: SpotlightEntry[];
  tone: "strong" | "weak";
  badgeLabel: (r: SpotlightEntry) => string;
  emptyMessage: string;
}) {
  const accent =
    tone === "strong"
      ? "border-l-teal-400 dark:border-l-teal-500"
      : "border-l-rose-400 dark:border-l-rose-500";
  return (
    <Card padding="md" className="min-h-[170px]">
      <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</h4>
      {rows.length === 0 ? (
        <p className="mt-3 text-xs text-ink-500 dark:text-ink-400">{emptyMessage}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {rows.map((r) => (
            <li
              key={r.prompt_id}
              className={`flex items-start justify-between gap-3 border-l-4 ${accent} rounded-r-md bg-ink-50 px-3 py-2 dark:bg-ink-900/60`}
            >
              <div className="min-w-0 flex-1">
                <Link
                  href={`/${brand}/prompts/${r.prompt_id}`}
                  className="block text-xs leading-relaxed text-ink-800 hover:text-accent dark:text-ink-100"
                >
                  {r.prompt_text || r.prompt_id}
                </Link>
                <div className="mt-1 font-mono text-[10px] tabular-nums text-ink-400 dark:text-ink-500">
                  {r.prompt_id}
                </div>
              </div>
              <Pill tone={tone === "strong" ? "win" : "danger"} size="xs">
                {badgeLabel(r)}
              </Pill>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// 자사 인식 정확도 — 직접 질문에서 정보부족·회피를 뺀 정상 응답 비율. (감성 분포와 동일한 막대 UI)
function RecognitionCard({ recognition }: { recognition: RecognitionAccuracy }) {
  const abnormal = Math.max(0, recognition.total - recognition.normal);
  const abnormalRate = Math.max(0, 100 - recognition.value);
  return (
    <Card padding="md" className="h-full">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">자사 인식 정확도</h4>
        <div className="flex items-center gap-3 text-[11px] text-ink-500 dark:text-ink-400">
          <LegendDot color={NORMAL_COLOR} label="정상" />
          <LegendDot color={ABNORMAL_COLOR} label="정보부족·회피" />
        </div>
      </div>
      <div className="mt-4 flex items-center gap-3">
        <div className="w-32 shrink-0">
          <div className="truncate text-[13px] font-medium text-ink-900 dark:text-ink-50">정상 응답</div>
          <div className="text-[10px] tabular-nums text-ink-400 dark:text-ink-500">
            총 {num(recognition.total)}건
          </div>
        </div>
        <div className="flex-1">
          <SegmentBar
            segments={[
              { label: "정상", count: recognition.normal, rate: recognition.value, color: NORMAL_COLOR },
              { label: "정보부족·회피", count: abnormal, rate: abnormalRate, color: ABNORMAL_COLOR, dark: true },
            ]}
          />
        </div>
      </div>
    </Card>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 rounded-sm" style={{ background: color }} />
      {label}
    </span>
  );
}
