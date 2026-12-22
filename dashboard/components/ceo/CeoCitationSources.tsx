import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { CeoCitations } from "@/lib/ceo-home/contracts";

/**
 * 인용 출처 지형 카드 — "앞으로 할 일"의 콘텐츠 가이드 본체.
 *
 * 성과 지표가 아니라 "어디에 발행해야 하나"의 근거 자료다. 항상 펼쳐진
 * 상태로 계획 문맥에 두고, 홈에는 해석 한 문장만 (작업과 효과 안) 남긴다.
 */
export function CitationTerrainCard({
  brand,
  citations,
}: {
  brand: string;
  citations: CeoCitations | null;
}) {
  if (!citations) {
    return (
      <div className="rounded-2xl border border-dashed border-ink-200 px-4 py-4 text-xs text-ink-400 dark:border-ink-700">
        아직 인용 데이터가 없습니다 — 다음 진단부터 AI가 참고한 출처 지형이
        여기에 표시됩니다.
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-hairline bg-surface px-5 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-ink-600 dark:text-ink-300">
          {citations.interpretation}
        </p>
        <span className="shrink-0 text-[10px] tabular-nums text-ink-400">
          인용 {citations.total.toLocaleString("ko-KR")}건 기준
        </span>
      </div>
      <div className="mt-3 grid gap-5 sm:grid-cols-2">
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-400">
            많이 참고한 채널
          </div>
          <ul className="mt-1.5 space-y-1">
            {citations.channels.map((channel) => (
              <li key={channel.label} className="flex items-center gap-2 text-xs">
                <span className="min-w-0 flex-1 truncate text-ink-700 dark:text-ink-200">
                  {channel.label}
                </span>
                <div className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-ink-100">
                  <div
                    className="h-full rounded-full bg-accent/70"
                    style={{ width: `${Math.min(100, channel.pct)}%` }}
                  />
                </div>
                <span className="w-14 shrink-0 text-right tabular-nums text-[11px] text-ink-500">
                  {channel.pct.toFixed(0)}% · {channel.count}
                </span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-400">
            많이 인용된 출처
          </div>
          <ul className="mt-1.5 space-y-1">
            {citations.domains.map((row) => (
              <li
                key={row.domain}
                className={`flex items-center gap-2 rounded-md px-1.5 py-0.5 text-xs ${
                  row.isOurs
                    ? "bg-accent-soft/60 font-semibold text-teal-800"
                    : "text-ink-700 dark:text-ink-200"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">{row.domain}</span>
                {row.isOurs ? (
                  <span className="shrink-0 rounded-full bg-white px-1.5 py-0.5 text-[9px] font-bold text-teal-700">
                    우리
                  </span>
                ) : null}
                <span className="shrink-0 tabular-nums text-[11px] text-ink-500">
                  {row.count}건
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="mt-3 text-right">
        <Link
          href={`/${brand}/sources`}
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-accent hover:underline"
        >
          전체 인용 출처 보기 <ChevronRight className="h-3 w-3" />
        </Link>
      </div>
    </div>
  );
}
