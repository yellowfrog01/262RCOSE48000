"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Pill } from "@/components/primitives/Pill";
import { PlatformBrandIcon } from "@/components/primitives/PlatformBrandIcon";
import { Section } from "@/components/primitives/Section";
import type { ClinicHomeData } from "@/lib/clinic/home-data";
import {
  compareMetric,
  pickHeadline,
  type CompetitorCount,
  type MonthlySummary,
  type RateWithCi,
} from "@/lib/clinic/monthly-metrics";
import {
  CLINIC_ENGINE_LABEL,
  DIAGNOSIS_FAQ,
  DIAGNOSIS_QUESTION,
  FEW_SAMPLES_LABEL,
  HELP_TEXT,
  NO_AD_RANK_NOTICE,
  failedNote,
  monthLabel,
  rateParts,
  reputationBasis,
  shortMonthLabel,
} from "@/lib/clinic/diagnosis-copy";
import { wilsonCI95 } from "@/lib/stats";
import { compareText, COMPARE_TONE } from "./RateBlock";

type MetricKey = keyof typeof DIAGNOSIS_QUESTION;

const METRIC_KEYS: MetricKey[] = ["mention", "reputation", "alternative", "headToHead"];
const METRIC_COLOR: Record<MetricKey, string> = {
  mention: "#3b82f6",
  reputation: "#8b5cf6",
  alternative: "#14b8a6",
  headToHead: "#ef4444",
};
const ENGINE_ICON: Record<string, string> = { openai: "chatgpt", gemini: "gemini", searchapi: "google" };

function metricRate(month: MonthlySummary, key: MetricKey): RateWithCi {
  if (key === "mention") return month.mentionRate;
  if (key === "reputation") return month.categories.reputation.positiveRate;
  if (key === "alternative") return month.categories.alternative.rate;
  return month.categories.headToHead.rate;
}

function RatePair({ rate }: { rate: RateWithCi | undefined }) {
  const parts = rate ? rateParts(rate) : null;
  if (!parts) return <span className="text-[14px] text-ink-500">측정 못 함</span>;
  return (
    <span className="whitespace-nowrap">
      <b className="text-[17px] font-bold tabular-nums text-ink-900 dark:text-ink-50">{parts.percent}</b>{" "}
      <span className="text-[13px] tabular-nums text-ink-600 dark:text-ink-300">{parts.count}</span>
    </span>
  );
}

function DetailRow({ label, rate, color }: { label: React.ReactNode; rate: RateWithCi | undefined; color: string }) {
  return (
    <li>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="flex min-w-0 items-center gap-2 text-[15px] font-medium text-ink-800 dark:text-ink-100">{label}</span>
        <RatePair rate={rate} />
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
        <div className="h-full rounded-full" style={{ width: `${(rate?.point ?? 0) * 100}%`, backgroundColor: color }} />
      </div>
    </li>
  );
}

function competitorRows(rows: CompetitorCount[], color: string) {
  return rows.map((c) => <DetailRow key={c.name} label={c.name} rate={wilsonCI95(c.hits, c.n)} color={color} />);
}

/** 고른 질문의 세부 내용. 질문마다 나누는 기준이 달라 제목·행·안내가 함께 바뀐다. */
function DetailPanel({ metric, month }: { metric: MetricKey; month: MonthlySummary }) {
  const color = METRIC_COLOR[metric];
  const { reputation, alternative, headToHead } = month.categories;
  let title: string;
  let caption: string;
  let rows: React.ReactNode;
  let note: string | null = null;
  if (metric === "mention") {
    const recommend = rateParts(month.recommendRate);
    title = "AI별 병원 이름이 나온 비율";
    caption = HELP_TEXT.engine;
    rows = Object.keys(CLINIC_ENGINE_LABEL).map((engine) => (
      <DetailRow
        key={engine}
        label={<><PlatformBrandIcon type={ENGINE_ICON[engine]} />{CLINIC_ENGINE_LABEL[engine]}</>}
        rate={month.byEngine[engine]}
        color={color}
      />
    ));
    note = recommend ? `가볼 만한 곳으로 꼽힌 비율은 ${recommend.percent}(${recommend.count})입니다.` : null;
  } else if (metric === "reputation") {
    const judged = reputation.positive + reputation.neutral + reputation.negative;
    title = "AI가 병원을 어떻게 말했나";
    caption = HELP_TEXT.reputation;
    rows = judged > 0 ? (
      <>
        <DetailRow label="좋게 말함" rate={wilsonCI95(reputation.positive, judged)} color={color} />
        <DetailRow label="좋고 나쁨 없이 말함" rate={wilsonCI95(reputation.neutral, judged)} color={color} />
        <DetailRow label="나쁘게 말함" rate={wilsonCI95(reputation.negative, judged)} color={color} />
      </>
    ) : null;
    note = reputationBasis(reputation.asked, judged, reputation.insufficient);
  } else if (metric === "alternative") {
    title = "병원별로 물었을 때";
    caption = HELP_TEXT.competitor;
    rows = competitorRows(alternative.byCompetitor, color);
  } else {
    title = "병원별 직접 비교";
    caption = HELP_TEXT.headToHead;
    rows = competitorRows(headToHead.byCompetitor, color);
    note = headToHead.rate.hasData
      ? `${headToHead.rate.n}번 중 상대 병원을 꼽은 답변은 ${headToHead.theirs}번, 어느 쪽도 꼽지 않은 답변은 ${headToHead.neither}번입니다.`
      : null;
  }
  const comparesClinics = metric === "alternative" || metric === "headToHead";
  return (
    <section className="min-w-0 rounded-2xl border border-hairline bg-surface p-5 sm:p-6">
      <h3 className="text-lg font-semibold text-ink-900 dark:text-ink-50">{title}</h3>
      <p className="mt-1 break-keep text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">{caption}</p>
      <ul className="mt-5 space-y-5">{rows}</ul>
      {note ? <p className="mt-5 break-keep text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">{note}</p> : null}
      {comparesClinics ? <p className="mt-2 break-keep text-[13px] font-medium leading-relaxed text-rose-700 dark:text-rose-300">{NO_AD_RANK_NOTICE}</p> : null}
    </section>
  );
}

function TrendChart({ months, metric, onPick }: { months: MonthlySummary[]; metric: MetricKey; onPick: (key: MetricKey) => void }) {
  const measured = months.filter((m) => !m.notMeasured);
  const data = months.map((m) => {
    const row: Record<string, string | number | null> = { label: shortMonthLabel(m.month) };
    for (const key of METRIC_KEYS) {
      const rate = metricRate(m, key);
      row[key] = !m.notMeasured && rate.hasData ? Number((rate.point * 100).toFixed(1)) : null;
    }
    return row;
  });
  // 고른 선이 다른 선 위에 그려지도록 맨 뒤로 보낸다.
  const order = [...METRIC_KEYS.filter((k) => k !== metric), metric];
  return (
    <section className="min-w-0 rounded-2xl border border-hairline bg-surface p-5 sm:p-6">
      <h3 className="text-lg font-semibold text-ink-900 dark:text-ink-50">월별 변화</h3>
      {measured.length > 1 ? (
        <>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {METRIC_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={key === metric}
              onClick={() => onPick(key)}
              className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] transition-colors ${key === metric ? "bg-ink-100 font-semibold text-ink-900 dark:bg-ink-800 dark:text-ink-50" : "text-ink-600 hover:bg-ink-100 dark:text-ink-300 dark:hover:bg-ink-800"}`}
            >
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: METRIC_COLOR[key] }} />
              {DIAGNOSIS_QUESTION[key].label}
            </button>
          ))}
        </div>
        <div className="mt-3 h-[280px] text-ink-900 dark:text-ink-50">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 24, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke="#e4e4e7" strokeDasharray="3 3" />
              <XAxis dataKey="label" padding={{ left: 28, right: 28 }} tick={{ fontSize: 13, fill: "#71717a" }} axisLine={{ stroke: "#d4d4d8" }} tickLine={false} />
              <YAxis domain={[0, 100]} ticks={[0, 25, 50, 75, 100]} unit="%" tick={{ fontSize: 12, fill: "#71717a" }} axisLine={false} tickLine={false} />
              <Tooltip
                formatter={(v: number | string, name: string) => [`${Number(v).toFixed(1)}%`, DIAGNOSIS_QUESTION[name as MetricKey]?.label ?? name]}
                contentStyle={{ fontSize: 13, borderRadius: 10, borderColor: "#e4e4e7" }}
              />
              {order.map((key) => (
                <Line
                  key={key}
                  dataKey={key}
                  stroke={METRIC_COLOR[key]}
                  strokeWidth={key === metric ? 3.5 : 2}
                  strokeOpacity={key === metric ? 1 : 0.45}
                  dot={{ r: key === metric ? 4.5 : 3, strokeWidth: 0, fill: METRIC_COLOR[key], fillOpacity: key === metric ? 1 : 0.45 }}
                  activeDot={{ r: 5, onClick: () => onPick(key) }}
                  onClick={() => onPick(key)}
                  style={{ cursor: "pointer" }}
                  label={key === metric ? { position: "top", fontSize: 13, fontWeight: 600, fill: "currentColor", formatter: (v: number | null) => (v == null ? "" : `${v.toFixed(1)}%`) } : false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
        </>
      ) : (
        <p className="mt-6 break-keep rounded-xl bg-surface-2 p-5 text-[15px] leading-relaxed text-ink-600 dark:text-ink-300">
          측정이 두 달 이상 쌓이면 이곳에 월별 변화가 그려집니다.
        </p>
      )}
    </section>
  );
}

function QuestionMix({ mix }: { mix: MonthlySummary["categories"]["questionMix"] }) {
  const parts = [
    { label: "병원 이름 없이", count: mix.neutral, color: METRIC_COLOR.mention },
    { label: "우리 병원 이름", count: mix.brandOnly, color: METRIC_COLOR.reputation },
    { label: "다른 병원 이름", count: mix.compOnly, color: METRIC_COLOR.alternative },
    { label: "직접 비교", count: mix.headToHead, color: METRIC_COLOR.headToHead },
  ];
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  if (total === 0) return null;
  const circumference = 2 * Math.PI * 36;
  let offset = 0;
  return (
    <div className="flex min-w-0 items-center gap-5 rounded-2xl border border-hairline bg-surface px-5 py-4">
      <svg viewBox="0 0 100 100" className="h-20 w-20 shrink-0" role="img" aria-label={`질문 ${total}개 구성`}>
        <g transform="rotate(-90 50 50)">
          {parts.map((p) => {
            const length = (p.count / total) * circumference;
            const circle = <circle key={p.label} cx="50" cy="50" r="36" fill="none" stroke={p.color} strokeWidth="12" strokeDasharray={`${length} ${circumference}`} strokeDashoffset={-offset} />;
            offset += length;
            return circle;
          })}
        </g>
        <text x="50" y="57" textAnchor="middle" fontSize="21" fontWeight="700" fill="currentColor">{total}</text>
      </svg>
      <div className="min-w-0">
        <p className="text-[13px] text-ink-600 dark:text-ink-300">이번 달 질문 {total}개</p>
        <ul className="mt-2 grid grid-cols-1 gap-x-5 gap-y-1 text-[13px] text-ink-800 dark:text-ink-100 sm:grid-cols-2">
          {parts.map((p) => (
            <li key={p.label} className="flex items-center gap-1.5 whitespace-nowrap">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: p.color }} />
              {p.label} <b className="tabular-nums">{p.count}</b>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function ClinicDiagnosis({ brand, data }: { brand: string; data: ClinicHomeData }) {
  const [metric, setMetric] = useState<MetricKey>("mention");
  const detailRef = useRef<HTMLDivElement>(null);
  // 카드가 세로로 쌓이는 폭에서는 바뀐 내용이 화면 밖에 있어 그 위치로 옮겨 준다.
  const pickMetric = (key: MetricKey) => {
    setMetric(key);
    if (window.matchMedia("(max-width: 1023px)").matches) detailRef.current?.scrollIntoView({ behavior: "smooth" });
  };
  const { current, comparison, previous } = pickHeadline(data.months);
  // 최신순으로 오므로 오래된 달부터 읽히게 뒤집고, 첫 측정 전의 달은 뺀다. 사이에 빠진 달은 남겨 둔다.
  const oldestFirst = [...data.months].reverse();
  const trendMonths = oldestFirst.slice(Math.max(0, oldestFirst.findIndex((m) => !m.notMeasured)));
  const notes = current
    ? [
        failedNote(current),
        current.absent > 0 ? `구글 AI 답변 표시 안 됨 ${current.absent}회 (계산에서 제외했습니다)` : null,
      ].filter((note): note is string => note !== null)
    : [];
  return (
    <div className="mx-auto max-w-6xl space-y-10 pb-10">
      {current ? (
        <div className="space-y-4">
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-[1_1_320px]">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-2xl font-bold tracking-tight text-ink-900 dark:text-ink-50">{monthLabel(current.month)} 결과</h2>
                {current.partial ? <Pill size="md" tone="warn">일부 측정</Pill> : null}
              </div>
              <p className="mt-1 break-keep text-[15px] leading-relaxed text-ink-600 dark:text-ink-300">
                환자가 AI에게 물었을 때 {data.brandName}이 어떻게 나오는지 보여 드립니다.
              </p>
              <Link href={`/${brand}/prompts`} className="mt-2 inline-block text-[13px] font-medium text-ink-700 underline hover:text-accent dark:text-ink-200">
                전문가 보기
              </Link>
            </div>
            <QuestionMix mix={current.categories.questionMix} />
          </header>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {METRIC_KEYS.map((key) => {
              const rate = metricRate(current, key);
              const parts = rateParts(rate);
              const compared = compareMetric(rate, previous ? metricRate(previous, key) : null, comparison);
              const selected = key === metric;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => pickMetric(key)}
                  className={`flex min-h-[172px] min-w-0 flex-col gap-2.5 rounded-2xl border-2 bg-surface p-5 text-left transition-colors ${selected ? "" : "border-hairline hover:border-ink-300"}`}
                  style={selected ? { borderColor: METRIC_COLOR[key] } : undefined}
                >
                  <span className="flex items-start gap-2 break-keep text-[15px] font-semibold leading-snug text-ink-900 dark:text-ink-50">
                    <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: METRIC_COLOR[key] }} />
                    {DIAGNOSIS_QUESTION[key].label}
                  </span>
                  {parts ? (
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      <span className="text-stat font-bold tabular-nums text-ink-900 dark:text-ink-50">{parts.percent}</span>
                      <span className="text-[14px] tabular-nums text-ink-600 dark:text-ink-300">{parts.count}</span>
                    </span>
                  ) : (
                    <span className="text-xl font-semibold text-ink-600 dark:text-ink-300">측정 못 함</span>
                  )}
                  <span className="break-keep text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">{DIAGNOSIS_QUESTION[key].meaning}</span>
                  {parts ? (
                    <span className="mt-auto">
                      {compared ? <Pill size="md" tone={COMPARE_TONE[compared.status]}>{compareText(compared)}</Pill> : <Pill size="md" tone="muted">{FEW_SAMPLES_LABEL}</Pill>}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div ref={detailRef} className="grid scroll-mt-4 gap-3 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:[&>*:first-child]:order-2">
            <DetailPanel metric={metric} month={current} />
            <TrendChart months={trendMonths} metric={metric} onPick={setMetric} />
          </div>

          {notes.length > 0 ? (
            <div className="space-y-1 px-1 pt-1 text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">
              {notes.map((note) => <p key={note}>{note}</p>)}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          <Link href={`/${brand}/prompts`} className="text-[13px] font-medium text-ink-700 underline hover:text-accent dark:text-ink-200">
            전문가 보기
          </Link>
          <p className="rounded-2xl border border-hairline bg-surface p-5 text-[15px] text-ink-600">아직 측정 결과가 없습니다. 첫 측정이 끝나면 이곳에 나타납니다.</p>
        </div>
      )}

      <Section id="faq" title="자주 묻는 질문">
        <div className="divide-y divide-hairline rounded-2xl border border-hairline bg-surface">
          {DIAGNOSIS_FAQ.map((item) => (
            <details key={item.q} className="group px-5 py-4">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 break-keep text-[15px] font-medium text-ink-900 dark:text-ink-50 [&::-webkit-details-marker]:hidden">
                {item.q}
                <ChevronDown className="h-4 w-4 shrink-0 text-ink-400 transition-transform group-open:rotate-180" />
              </summary>
              <p className="mt-2 break-keep text-[15px] leading-relaxed text-ink-600 dark:text-ink-300">{item.a}</p>
            </details>
          ))}
        </div>
      </Section>
    </div>
  );
}
