import Link from "next/link";
import { Card } from "@/components/primitives/Card";
import { Pill } from "@/components/primitives/Pill";
import { PctDelta, SectionDelta, cardMdePp, cardPrimaryValue, type ComparableCategoryMetric } from "@/components/primitives/Delta";
import { H2HTrendSection } from "@/components/category/H2HTrendSection";
import { num, pct } from "@/lib/format";
import type { H2HTrendPoint } from "@/lib/trends/h2h-competitor";
import type { CategoryCard, H2HByCompetitor, SpotlightEntry } from "@/types";

export function H2HDetail({
  brand,
  rows,
  previousByCompetitor = {},
  previousCard,
  previousLabel = null,
  card,
  winSpotlight,
  lossSpotlight,
  h2hTrends = {},
}: {
  brand: string;
  rows: H2HByCompetitor[];
  previousByCompetitor?: Record<string, H2HByCompetitor>;
  previousCard?: ComparableCategoryMetric;
  previousLabel?: string | null;
  card?: CategoryCard;
  winSpotlight: SpotlightEntry[];
  lossSpotlight: SpotlightEntry[];
  h2hTrends?: Record<string, H2HTrendPoint[]>;
}) {
  return (
    <div className="space-y-4">
      <SectionDelta
        label={`직접 비교 ${card?.primary_metric_label || "승률"} (회차 비교)`}
        before={cardPrimaryValue(previousCard)}
        after={cardPrimaryValue(card)}
        previousLabel={previousLabel}
        mdePp={cardMdePp(card)}
        higherIsBetter
      />
      <H2HTrendSection
        rows={rows ?? []}
        trends={h2hTrends}
        previousByCompetitor={previousByCompetitor}
      />

      <p className="text-xs leading-relaxed text-ink-500 dark:text-ink-400">
        직접 비교는 비교 포지셔닝 진단입니다. 승률이 낮은 경쟁사를 상대로는 비교 메시지/리뷰/차별 콘텐츠를 강화해야 합니다.
        <br />
        <span className="text-ink-400 dark:text-ink-500">
          무승부(draw)에는 AI가 한쪽을 명시 추천하지 않고 양쪽을 나란히 설명만 한 &quot;결정 유보&quot; 케이스도 포함됩니다. 무승부 비율이 지나치게 높다면 AI 답변에 차별화 신호를 아직 충분히 주지 못했다는 뜻입니다.
        </span>
      </p>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <SpotlightBlock
          brand={brand}
          title="승리 프롬프트 top 3"
          rows={winSpotlight}
          tone="win"
          badgeLabel={(r) => `승 ${num(r.wins)}`}
          emptyMessage="승리가 기록된 프롬프트가 없습니다."
        />
        <SpotlightBlock
          brand={brand}
          title="패배 프롬프트 top 3"
          rows={lossSpotlight}
          tone="loss"
          badgeLabel={(r) => `패 ${num(r.losses)}`}
          emptyMessage="패배가 기록된 프롬프트가 없습니다."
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
  tone: "win" | "loss";
  badgeLabel: (r: SpotlightEntry) => string;
  emptyMessage: string;
}) {
  const accent =
    tone === "win"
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
                <div className="mt-1 flex items-center gap-2 text-[10px] text-ink-400 dark:text-ink-500">
                  <span className="font-mono tabular-nums">{r.prompt_id}</span>
                  {r.target_competitor ? <span>· vs {r.target_competitor}</span> : null}
                </div>
              </div>
              <Pill tone={tone} size="xs">
                {badgeLabel(r)}
              </Pill>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
