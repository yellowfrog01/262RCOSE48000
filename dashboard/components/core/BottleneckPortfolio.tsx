import { Card } from "@/components/primitives/Card";

export interface BottleneckCardData {
  bottleneck_id?: string | null;
  label?: string | null;
  scope_key?: string | null;
  scope_level?: string | null;
  category_code?: string | null;
  subcategory?: string | null;
  metric_key?: string | null;
  metric_count?: number | null;
  metric_denom?: number | null;
  metric_rate?: number | null;
  observed_fact?: string | null;
  limitation?: string | null;
  hypothesis?: string | null;
  action?: string | null;
}

export interface BottleneckUnassessableData {
  scope_key?: string | null;
  category_code?: string | null;
  subcategory?: string | null;
  reason_code?: string | null;
  detail?: string | null;
}

export interface BottleneckPortfolioData {
  cards?: BottleneckCardData[] | null;
  unassessable?: BottleneckUnassessableData[] | null;
  quality?: {
    input_rows?: number | null;
  } | null;
}

const MAX_CARDS = 4;

const CATEGORY_LABELS: Record<string, string> = {
  NEUTRAL: "중립 질문",
  BRAND_ONLY: "브랜드 지명 질문",
  COMP_ONLY: "경쟁사 대안 질문",
  H2H: "직접 비교 질문",
};

const BOTTLENECK_TONES: Record<
  string,
  { badge: string; border: string }
> = {
  B1: {
    badge: "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300",
    border: "border-rose-200 dark:border-rose-900/50",
  },
  B2: {
    badge: "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
    border: "border-amber-200 dark:border-amber-900/50",
  },
  B3: {
    badge: "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
    border: "border-sky-200 dark:border-sky-900/50",
  },
  B4: {
    badge: "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300",
    border: "border-violet-200 dark:border-violet-900/50",
  },
};

const DEFAULT_TONE = {
  badge: "bg-ink-100 text-ink-700 dark:bg-ink-700 dark:text-ink-200",
  border: "border-ink-200 dark:border-ink-700",
};

function finiteNonNegative(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function metricLabel(card: BottleneckCardData): string {
  const count = finiteNonNegative(card.metric_count);
  const denom = finiteNonNegative(card.metric_denom);
  const rate = finiteNonNegative(card.metric_rate);
  const countLabel =
    count !== null && denom !== null ? `${count}/${denom}회` : "분자·분모 미측정";
  const rateLabel =
    rate !== null && rate <= 1
      ? `엔진 평균 ${Math.round(rate * 1000) / 10}%`
      : "비율 미측정";
  return `${countLabel} · ${rateLabel}`;
}

function scopeLabel(card: BottleneckCardData): string {
  const category = card.category_code
    ? CATEGORY_LABELS[card.category_code] ?? card.category_code
    : "전체 질문";
  const subcategory = card.subcategory?.trim();
  return subcategory ? `${category} · ${subcategory}` : category;
}

function text(value: string | null | undefined, fallback: string): string {
  const normalized = value?.trim();
  return normalized || fallback;
}

function BottleneckCard({ card, index }: { card: BottleneckCardData; index: number }) {
  const id = text(card.bottleneck_id, `B${index + 1}`);
  const tone = BOTTLENECK_TONES[id] ?? DEFAULT_TONE;

  return (
    <Card className={`border ${tone.border}`} padding="md">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded-full px-2.5 py-1 text-[10px] font-semibold ${tone.badge}`}>
              {id}
            </span>
            <span className="text-[11px] text-ink-500 dark:text-ink-400">
              {scopeLabel(card)}
            </span>
          </div>
          <h4 className="mt-2 text-sm font-semibold leading-snug text-ink-900 dark:text-ink-50">
            {text(card.label, "우선 확인이 필요한 병목")}
          </h4>
        </div>
        <span className="shrink-0 rounded-full bg-ink-50 px-3 py-1 text-[11px] tabular-nums text-ink-600 dark:bg-ink-900/70 dark:text-ink-300">
          {metricLabel(card)}
        </span>
      </div>

      <dl className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-ink-50/80 px-3.5 py-3 dark:bg-ink-900/60">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400">
            확인된 사실
          </dt>
          <dd className="mt-1 text-xs leading-relaxed text-ink-800 dark:text-ink-100">
            {text(card.observed_fact, "관측 사실 설명이 준비되지 않았습니다.")}
          </dd>
        </div>

        <div className="rounded-xl bg-amber-50/70 px-3.5 py-3 dark:bg-amber-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-amber-700 dark:text-amber-400">
            판정 한계
          </dt>
          <dd className="mt-1 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
            {text(card.limitation, "현재 관측 범위 안에서만 해석할 수 있습니다.")}
          </dd>
        </div>

        <div className="rounded-xl bg-sky-50/70 px-3.5 py-3 dark:bg-sky-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-sky-700 dark:text-sky-400">
            원인 가설
          </dt>
          <dd className="mt-1 text-xs leading-relaxed text-sky-900 dark:text-sky-200">
            {text(card.hypothesis, "추가 관측으로 원인 가설을 확인해야 합니다.")}
          </dd>
        </div>

        <div className="rounded-xl bg-teal-50/70 px-3.5 py-3 dark:bg-teal-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-teal-700 dark:text-teal-400">
            권장 조치
          </dt>
          <dd className="mt-1 text-xs leading-relaxed text-teal-900 dark:text-teal-200">
            {text(card.action, "추가 진단 뒤 조치를 확정합니다.")}
          </dd>
        </div>
      </dl>
    </Card>
  );
}

function AssessmentHold({ count }: { count: number }) {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3 dark:border-amber-900/40 dark:bg-amber-900/10">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-xs font-semibold text-amber-900 dark:text-amber-200">
          판정 보류
        </span>
        <span className="text-xs leading-relaxed text-amber-800 dark:text-amber-300">
          {count > 0
            ? `표본 또는 출처 관측 범위가 부족한 ${count}개 범위는 실패로 분류하지 않았습니다.`
            : "진단 데이터가 충분하지 않아 병목을 실패로 분류하지 않았습니다."}
        </span>
      </div>
    </div>
  );
}

export function BottleneckPortfolio({
  portfolio,
}: {
  portfolio?: BottleneckPortfolioData | null;
}) {
  if (!portfolio) return null;

  const cards = Array.isArray(portfolio.cards)
    ? portfolio.cards.slice(0, MAX_CARDS)
    : [];
  const unassessable = Array.isArray(portfolio.unassessable)
    ? portfolio.unassessable
    : [];
  const hasInputRows = finiteNonNegative(portfolio.quality?.input_rows);
  const hasInsufficientCoverage = unassessable.length > 0 || hasInputRows === 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400">
            개선 병목 포트폴리오
          </div>
          <h3 className="mt-1 text-sm font-semibold text-ink-900 dark:text-ink-50">
            무엇부터 고쳐야 하는가
          </h3>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-ink-600 dark:text-ink-300">
            질문 유형별로 같은 카드를 반복하지 않고, 전체 범위에서 B1~B4 병목마다 가장
            취약한 범위 하나만 골라 최대 4개까지 보여줍니다. 검색 후보가 공개되지 않은
            경우에는 검색 실패로 확정하지 않습니다.
          </p>
        </div>
        {cards.length > 0 ? (
          <span className="rounded-full bg-accent-soft px-3 py-1 text-xs font-semibold text-accent dark:bg-accent/15">
            우선 병목 {cards.length}개
          </span>
        ) : null}
      </div>

      {cards.length > 0 ? (
        <div className="grid gap-4 xl:grid-cols-2">
          {cards.map((card, index) => (
            <BottleneckCard
              key={`${card.bottleneck_id ?? "bottleneck"}-${card.scope_key ?? index}`}
              card={card}
              index={index}
            />
          ))}
        </div>
      ) : hasInsufficientCoverage ? (
        <AssessmentHold count={unassessable.length} />
      ) : (
        <div className="rounded-xl border border-teal-200 bg-teal-50/60 px-4 py-3 text-xs text-teal-900 dark:border-teal-900/40 dark:bg-teal-900/10 dark:text-teal-200">
          현재 내부 기준에서 우선 병목이 확인되지 않았습니다. 다음 회차에서 유지 여부를 다시
          확인합니다.
        </div>
      )}

      {cards.length > 0 && unassessable.length > 0 ? (
        <AssessmentHold count={unassessable.length} />
      ) : null}
    </div>
  );
}
