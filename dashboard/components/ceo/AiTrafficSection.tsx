"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { CheckCircle2, CircleDashed, Link2, Users } from "lucide-react";
import { Eye } from "lucide-react";
import {
  AI_TRAFFIC_SOURCES,
  anySourceConnected,
  exposureConnected,
  trafficConnected,
  type AiTraffic,
} from "@/lib/ai-traffic/contracts";
import { urlsMatch } from "@/lib/url-match";
import { PlatformBrandIcon } from "@/components/primitives/PlatformBrandIcon";

/** 유입 데이터의 플랫폼명 → 드롭다운 아이콘 타입 매핑. */
function platformIconType(name: string): string {
  const key = name.toLowerCase();
  if (key.includes("chatgpt") || key.includes("openai")) return "chatgpt";
  if (key.includes("gemini")) return "gemini";
  if (key.includes("perplexity")) return "perplexity";
  if (key.includes("claude")) return "claude";
  if (key.includes("google") || key.includes("overview")) return "google";
  return "unknown";
}

/**
 * "AI 검색을 통한 유입" — 사장님 서사의 두 번째 박자("그래서 손님이 온다").
 * 소스(GA4/서치 콘솔/자체 측정) 연동 전에는 준비 카드, 연동 후에는
 * 확인된 유입(하한선 프레임) 헤드라인 + 주간 추이 + 플랫폼/유입 페이지.
 */
export function AiTrafficSection({
  traffic,
  publishedUrls,
}: {
  traffic: AiTraffic | null;
  publishedUrls: string[];
}) {
  // 깔때기 2층: 노출(구글 AI 검색에 보여짐, GSC) → 방문(실제 클릭 유입, GA4/자체 측정).
  // 서로 다른 단계의 숫자라 절대 합산하지 않고 층으로 나눠 보여준다.
  if (!anySourceConnected(traffic) || !traffic) {
    return (
      <section>
        <SectionTitle icon="users" text="AI 검색 노출과 유입" />
        <PendingCard traffic={traffic} />
      </section>
    );
  }
  return (
    <section className="grid gap-4 lg:grid-cols-2">
      <div className="flex flex-col">
        <SectionTitle icon="eye" text="AI 검색에 노출 (구글 AI Overviews·AI Mode)" />
        {exposureConnected(traffic) ? (
          <ExposureView traffic={traffic} publishedUrls={publishedUrls} />
        ) : (
          <MiniPending text="구글 서치 콘솔 노출 데이터를 회차마다 반영합니다." />
        )}
      </div>
      <div className="flex flex-col">
        <SectionTitle icon="users" text="AI 검색을 통한 방문" />
        {trafficConnected(traffic) ? (
          <ConnectedView traffic={traffic} publishedUrls={publishedUrls} />
        ) : (
          <MiniPending text="GA4 조회 계정 초대 또는 측정 코드 설치가 완료되면 표시됩니다." />
        )}
      </div>
    </section>
  );
}

function SectionTitle({ icon, text }: { icon: "eye" | "users"; text: string }) {
  const Icon = icon === "eye" ? Eye : Users;
  return (
    <h3 className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-ink-900 dark:text-ink-50">
      <Icon className="h-4 w-4 text-accent" /> {text}
    </h3>
  );
}

function MiniPending({ text }: { text: string }) {
  return (
    <div className="flex-1 rounded-2xl border border-dashed border-ink-200 bg-ink-50/50 px-5 py-3 text-[12px] text-ink-500 dark:border-ink-700 dark:bg-ink-900/40">
      {text}
    </div>
  );
}

/** 노출 층 — 구글 AI 검색 결과 안에 우리 링크가 보여진 횟수 (클릭 전 단계). */
function ExposureView({ traffic, publishedUrls }: { traffic: AiTraffic; publishedUrls: string[] }) {
  const weekly = traffic.impressions_weekly;
  const latest = weekly[weekly.length - 1] ?? null;
  const previous = weekly[weekly.length - 2] ?? null;
  const delta = latest && previous ? latest.impressions - previous.impressions : null;
  const totalImpressions = weekly.reduce((sum, week) => sum + week.impressions, 0);
  return (
    <div className="flex-1 rounded-2xl border border-hairline bg-surface px-5 py-4">
      <div className="flex flex-wrap items-end gap-6">
        <div>
          <div className="text-[11px] text-ink-500">이번 주 노출</div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50">
              {latest ? latest.impressions.toLocaleString("ko-KR") : "—"}회
            </span>
            {delta !== null ? (
              <span
                className={`text-[11px] font-semibold tabular-nums ${
                  delta > 0 ? "text-teal-600" : delta < 0 ? "text-rose-500" : "text-ink-400"
                }`}
              >
                {delta > 0 ? "+" : ""}
                {delta.toLocaleString("ko-KR")}회
              </span>
            ) : null}
          </div>
        </div>
        <div>
          <div className="text-[11px] text-ink-500">최근 {weekly.length}주 합계</div>
          <div className="mt-0.5 text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50">
            {totalImpressions.toLocaleString("ko-KR")}회
          </div>
        </div>
        {traffic.impressions_pages.length > 0 ? (
          <div>
            <div className="text-[11px] text-ink-500">AI 답변에 실린 페이지</div>
            <div className="mt-0.5 text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50">
              {traffic.impressions_pages.length.toLocaleString("ko-KR")}개
            </div>
          </div>
        ) : null}
      </div>
      {weekly.length >= 2 ? (
        <div className="mt-3">
          <ResponsiveContainer width="100%" height={130}>
            <AreaChart data={weekly} margin={{ top: 4, right: 6, left: -18, bottom: 0 }}>
              <defs>
                <linearGradient id="ai-exposure-fill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#14B8A6" stopOpacity={0.18} />
                  <stop offset="100%" stopColor="#14B8A6" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 9, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fontSize: 9, fill: "#94a3b8" }} axisLine={false} tickLine={false} allowDecimals={false} />
              <Tooltip
                formatter={(v: number | string) => [`${Number(v).toLocaleString("ko-KR")}회`, "노출"]}
                contentStyle={{ fontSize: 11, borderRadius: 8, borderColor: "#e4e4e7" }}
              />
              <Area
                type="monotone"
                dataKey="impressions"
                stroke="#14B8A6"
                strokeWidth={2.5}
                fill="url(#ai-exposure-fill)"
                dot={{ r: 3, strokeWidth: 0, fill: "#14B8A6" }}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      ) : null}
      {traffic.impressions_pages.length > 0 ? (
        <div className="mt-4">
          <div className="text-[11px] font-semibold text-ink-600 dark:text-ink-300">
            AI 답변에 실린 우리 페이지
          </div>
          <ul className="mt-2 space-y-1.5">
            {traffic.impressions_pages.slice(0, 5).map((page) => {
              const ours = publishedUrls.some((url) => urlsMatch(url, page.url));
              let display = page.url;
              try {
                const u = new URL(page.url);
                display = `${u.pathname}${u.search}` || "/";
              } catch {
                // 원문 유지
              }
              return (
                <li
                  key={page.url}
                  className="flex items-center gap-2 rounded-lg bg-ink-50/70 px-2.5 py-2 text-xs text-ink-700 dark:bg-ink-800/40 dark:text-ink-200"
                >
                  <span className="truncate" title={page.url}>
                    {display}
                  </span>
                  {ours ? (
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-teal-50 px-1.5 py-0.5 text-[9px] font-semibold text-teal-700">
                      <Link2 className="h-2.5 w-2.5" /> 우리가 만든 글
                    </span>
                  ) : null}
                  <span className="ml-auto shrink-0 tabular-nums font-semibold text-teal-700">
                    {page.impressions.toLocaleString("ko-KR")}회
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function PendingCard({ traffic }: { traffic: AiTraffic | null }) {
  return (
    <div className="rounded-2xl border border-dashed border-ink-200 bg-ink-50/50 px-5 py-4 dark:border-ink-700 dark:bg-ink-900/40">
      <p className="text-[12px] leading-relaxed text-ink-600 dark:text-ink-300">
        연결이 완료되면 구글 AI 검색에 노출된 횟수와, AI 검색(ChatGPT·Gemini 등)에서
        실제로 방문한 고객 수가 단계별로 표시됩니다.
      </p>
      <ul className="mt-3 space-y-2">
        {AI_TRAFFIC_SOURCES.map((source) => {
          const state = traffic?.sources[source.key];
          const on = Boolean(state?.connected);
          return (
            <li key={source.key} className="flex items-start gap-2 text-xs">
              {on ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-teal-600" />
              ) : (
                <CircleDashed className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-300" />
              )}
              <span className={on ? "font-medium text-ink-700 dark:text-ink-200" : "text-ink-500"}>
                <span className="mr-1.5 rounded bg-ink-100 px-1 py-0.5 text-[9px] font-semibold text-ink-500">
                  {source.kind === "exposure" ? "노출" : "방문"}
                </span>
                {source.label}
                <span className="ml-1.5 text-[11px] text-ink-400">
                  {on ? state?.note || "연결됨" : source.pending}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ConnectedView({
  traffic,
  publishedUrls,
}: {
  traffic: AiTraffic;
  publishedUrls: string[];
}) {
  const weekly = traffic.weekly;
  const latest = weekly[weekly.length - 1] ?? null;
  const previous = weekly[weekly.length - 2] ?? null;
  const totalVisitors = weekly.reduce((sum, week) => sum + week.visitors, 0);
  const totalAllVisitors = weekly.reduce(
    (sum, week) => sum + (week.total_visitors ?? 0),
    0,
  );
  const share =
    latest && latest.total_visitors && latest.total_visitors > 0
      ? (latest.visitors / latest.total_visitors) * 100
      : null;
  const delta = latest && previous ? latest.visitors - previous.visitors : null;
  const oursVisitors = traffic.landing_pages
    .filter((page) => publishedUrls.some((url) => urlsMatch(url, page.url)))
    .reduce((sum, page) => sum + page.visitors, 0);
  const hasDetectedTraffic = weekly.some((week) => week.visitors > 0);
  const connectedLabels = [
    traffic.sources.ga4.connected ? "GA4" : null,
    traffic.sources.server.connected ? "자체 측정" : null,
  ].filter((label): label is string => Boolean(label));
  const sourceNote =
    (traffic.sources.ga4.connected && traffic.sources.ga4.note) ||
    (traffic.sources.server.connected && traffic.sources.server.note) ||
    "";

  return (
    <div className="flex-1 rounded-2xl border border-hairline bg-surface px-5 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 rounded-full bg-teal-50 px-2 py-1 text-[10px] font-semibold text-teal-700">
          <CheckCircle2 className="h-3 w-3" />
          {connectedLabels.join(" · ")} 연결됨
        </span>
        {latest ? (
          <span className="text-[10px] tabular-nums text-ink-400">{latest.label} 주간 기준</span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-6">
          <div>
            <div className="text-[11px] text-ink-500">이번 주 확인된 AI 유입</div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50">
                {latest ? latest.visitors.toLocaleString("ko-KR") : "—"}명
              </span>
              {delta !== null ? (
                <span
                  className={`text-[11px] font-semibold tabular-nums ${
                    delta > 0 ? "text-teal-600" : delta < 0 ? "text-rose-500" : "text-ink-400"
                  }`}
                >
                  {delta === 0 ? "전주와 동일" : `${delta > 0 ? "+" : ""}${delta}명`}
                </span>
              ) : null}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-ink-500">최근 {weekly.length}주 AI 유입</div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50">
                {totalVisitors.toLocaleString("ko-KR")}명
              </span>
              {oursVisitors > 0 ? (
                <span className="text-[11px] font-semibold text-teal-700">
                  이 중 {oursVisitors.toLocaleString("ko-KR")}명은 우리가 발행한 글로
                </span>
              ) : null}
            </div>
          </div>
          {latest?.total_visitors !== null && latest?.total_visitors !== undefined ? (
            <div>
              <div className="text-[11px] text-ink-500">이번 주 활성 사용자</div>
              <div className="mt-0.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50">
                  {latest.total_visitors.toLocaleString("ko-KR")}명
                </span>
                {share !== null ? (
                  <span className="text-[11px] font-semibold tabular-nums text-ink-400">
                    AI {share.toFixed(1)}%
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {weekly.length >= 2 && hasDetectedTraffic ? (
        <div className="mt-4">
          <ResponsiveContainer width="100%" height={130}>
            <AreaChart data={weekly} margin={{ top: 4, right: 6, left: -24, bottom: 0 }}>
              <defs>
                <linearGradient id="ai-traffic-fill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#14B8A6" stopOpacity={0.18} />
                  <stop offset="100%" stopColor="#14B8A6" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 9, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fontSize: 9, fill: "#94a3b8" }} axisLine={false} tickLine={false} allowDecimals={false} />
              <Tooltip
                formatter={(v: number | string) => [`${Number(v).toLocaleString("ko-KR")}명`, "AI 유입"]}
                contentStyle={{ fontSize: 11, borderRadius: 8, borderColor: "#e4e4e7" }}
              />
              <Area
                type="monotone"
                dataKey="visitors"
                stroke="#14B8A6"
                strokeWidth={2.5}
                fill="url(#ai-traffic-fill)"
                dot={{ r: 3, strokeWidth: 0, fill: "#14B8A6" }}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      ) : weekly.length > 0 ? (
        <div className="mt-4 rounded-xl bg-ink-50/70 px-4 py-3 text-[11px] leading-relaxed text-ink-500 dark:bg-ink-800/40">
          GA4는 정상 수집 중이며 최근 {weekly.length}주 주간 활성 사용자 합계는{" "}
          {totalAllVisitors.toLocaleString("ko-KR")}명입니다. 이 중 출처로 확인 가능한 AI
          추천 사이트 유입은 0명입니다.
        </div>
      ) : null}

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {traffic.platforms.length > 0 ? (
          <div>
            <div className="text-[11px] font-semibold text-ink-600 dark:text-ink-300">
              어떤 AI에서 왔나
            </div>
            <ul className="mt-2 space-y-1.5">
              {traffic.platforms.map((platform) => {
                const sum = traffic.platforms.reduce((acc, p) => acc + p.visitors, 0);
                const pct = sum > 0 ? Math.round((platform.visitors / sum) * 100) : 0;
                return (
                  <li
                    key={platform.name}
                    className="flex items-center gap-2 rounded-lg bg-ink-50/70 px-2.5 py-2 text-xs text-ink-700 dark:bg-ink-800/40 dark:text-ink-200"
                  >
                    <PlatformBrandIcon type={platformIconType(platform.name)} size="sm" />
                    <span>{platform.name}</span>
                    <span className="ml-auto tabular-nums">
                      <span className="font-semibold text-teal-700">{platform.visitors.toLocaleString("ko-KR")}명</span>
                      <span className="text-ink-400"> · {pct}%</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        {traffic.landing_pages.length > 0 ? (
          <div>
            <div className="text-[11px] font-semibold text-ink-600 dark:text-ink-300">
              어느 페이지로 들어왔나
            </div>
            <ul className="mt-2 space-y-1.5">
              {traffic.landing_pages.slice(0, 5).map((page) => {
                const ours = publishedUrls.some((url) => urlsMatch(url, page.url));
                let display = page.url;
                try {
                  const u = new URL(page.url);
                  display = `${u.pathname}${u.search}` || "/";
                } catch {
                  // 원문 유지
                }
                return (
                  <li
                    key={page.url}
                    className="flex items-center gap-2 rounded-lg bg-ink-50/70 px-2.5 py-2 text-xs text-ink-700 dark:bg-ink-800/40 dark:text-ink-200"
                  >
                    <span className="truncate" title={page.url}>
                      {display}
                    </span>
                    {ours ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-teal-50 px-1.5 py-0.5 text-[9px] font-semibold text-teal-700">
                        <Link2 className="h-2.5 w-2.5" /> 우리가 만든 글
                      </span>
                    ) : null}
                    <span className="ml-auto shrink-0 tabular-nums font-semibold text-teal-700">
                      {page.visitors.toLocaleString("ko-KR")}명
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
      {sourceNote ? (
        <p className="mt-3 text-[10px] leading-relaxed text-ink-400">
          {sourceNote}
        </p>
      ) : null}
    </div>
  );
}
