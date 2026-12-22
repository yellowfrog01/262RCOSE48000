import Link from "next/link";
import { Card } from "@/components/primitives/Card";
import { Pill } from "@/components/primitives/Pill";
import { SectionDelta, cardMdePp, cardPrimaryValue, type ComparableCategoryMetric } from "@/components/primitives/Delta";
import { num } from "@/lib/format";
import { NeutralBrandRankingTable } from "@/components/category/NeutralBrandRankingTable";
import { CompExposureSection } from "@/components/category/CompExposureSection";
import type { PromptTrendPoint } from "@/lib/trends/prompt";
import type {
  CategoryCard,
  CompOnlyByCompetitor,
  NeutralBrandRanking,
  SpotlightEntry,
} from "@/types";

export function CompOnlyDetail({
  brand,
  rows,
  previousByCompetitor = {},
  previousCard,
  previousLabel = null,
  card,
  surfacedSpotlight,
  notSurfacedSpotlight,
  brandRanking = null,
  compTrends = {},
}: {
  brand: string;
  rows: CompOnlyByCompetitor[];
  previousByCompetitor?: Record<string, CompOnlyByCompetitor>;
  previousCard?: ComparableCategoryMetric;
  previousLabel?: string | null;
  card?: CategoryCard;
  surfacedSpotlight: SpotlightEntry[];
  notSurfacedSpotlight: SpotlightEntry[];
  brandRanking?: NeutralBrandRanking | null;
  compTrends?: Record<string, PromptTrendPoint[]>;
}) {
  const sectionDelta =
    previousCard || card ? (
      <SectionDelta
        label="경쟁사 대안 노출률 (회차 비교)"
        before={cardPrimaryValue(previousCard)}
        after={cardPrimaryValue(card)}
        previousLabel={previousLabel}
        mdePp={cardMdePp(card)}
        higherIsBetter
      />
    ) : null;

  return (
    <div className="space-y-4">
      {sectionDelta}
      <div className="grid grid-cols-1 items-stretch gap-4 lg:h-[520px] lg:grid-cols-5">
        <div className="lg:col-span-3 h-full min-h-0">
          <CompExposureSection
            rows={rows}
            trends={compTrends}
            previousByCompetitor={previousByCompetitor}
          />
        </div>

        <div className="lg:col-span-2 h-full min-h-0">
          <NeutralBrandRankingTable brand={brand} data={brandRanking} title="브랜드 랭킹" />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <SpotlightBlock
          brand={brand}
          title="대안으로 자주 등장한 프롬프트"
          rows={surfacedSpotlight}
          tone="strong"
          badgeLabel={(r) => `소환 ${num(r.surfaced_count)}`}
          emptyMessage="대안으로 등장한 프롬프트가 없습니다."
        />
        <SpotlightBlock
          brand={brand}
          title="대안으로 전혀 나오지 않은 프롬프트"
          rows={notSurfacedSpotlight}
          tone="weak"
          badgeLabel={(r) => `미노출 ${num(r.not_surfaced_count)}`}
          emptyMessage="모든 경쟁사 대안 질문에서 최소 1회는 소환되었습니다."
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
                <div className="mt-1 flex items-center gap-2 text-[10px] text-ink-400 dark:text-ink-500">
                  <span className="font-mono tabular-nums">{r.prompt_id}</span>
                  {r.target_competitor ? <span>· vs {r.target_competitor}</span> : null}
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
