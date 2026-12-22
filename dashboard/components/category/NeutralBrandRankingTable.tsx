"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card } from "@/components/primitives/Card";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { SUBJ_OURS, SUBJ_COMP, SUBJ_NONE } from "@/components/sources/citation-style";
import { num, pct, clampPct } from "@/lib/format";
import type { NeutralBrandRanking, NeutralBrandRow } from "@/types";

// 이 줄 수를 넘으면 펼치기 버튼 대신 스크롤로 전환
const SCROLL_AFTER = 7;

export function NeutralBrandRankingTable({
  brand,
  data,
  title = "브랜드 랭킹",
  description,
  compact = false,
  hideSubject = false,
}: {
  brand: string;
  data: NeutralBrandRanking | null;
  title?: string;
  description?: string;
  // 개요 컴팩트 배치용 — "점유율 분포"·"분류" 컬럼을 숨겨 가로 폭을 줄임.
  compact?: boolean;
  // "분류"(우리/경쟁사/기타) 컬럼만 숨김.
  hideSubject?: boolean;
}) {
  if (!data || !data.rows || data.rows.length === 0) {
    return (
      <DataSlotPlaceholder
        title={title}
        message="브랜드별 등장 데이터가 아직 없습니다. 다음 진단에서도 이 위치에 동일한 랭킹이 누적됩니다."
      />
    );
  }

  const topShare = data.rows[0]?.share ?? 0;
  const noBrandsSurfaced =
    data.rows.length === 1 && data.rows[0].brand === "None" && data.rows[0].share === 0;

  const showExpand = data.rows.length > SCROLL_AFTER && !compact;
  const rowsToRender = compact ? data.rows.slice(0, 7) : data.rows;

  return (
    <Card
      padding="none"
      className="flex h-full flex-col bg-surface p-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</h3>
        {description ? <span className="text-[11px] text-ink-400">{description}</span> : null}
      </div>

      {noBrandsSurfaced ? (
        <div className="mt-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200">
          <strong className="font-semibold">⚠ 응답에서 특정 브랜드명이 거의 등장하지 않음.</strong>{" "}
          AI가 일반 카테고리어(예: “케겔 트레이너”, “저항밴드”)나 기능·증상 설명으로만 답변하고
          구체 브랜드를 언급하지 않은 결과입니다. 이는 (1) 해당 카테고리의 브랜드 인지도가 시장 전반적으로 낮거나
          (2) AI가 검색을 적극적으로 호출하지 않은 결과일 수 있으며, 그 자체가 진단 신호입니다.
          더 큰 모델(예: gpt-5.4 풀 버전)로 재실행하면 다른 분포가 나올 수 있어요.
        </div>
      ) : null}

      <div
        className={`min-h-0 flex-1 overflow-y-auto ${compact ? "mt-3" : "mt-4"}`}
      >
        <table className={`w-full text-[13px] ${compact ? "table-fixed" : ""}`}>
          <thead className="text-[11px] text-ink-400 dark:text-ink-50">
            <tr className="text-left [&>th]:sticky [&>th]:top-0 [&>th]:z-10 [&>th]:bg-surface">
              <th className={`pb-2 font-medium ${compact ? "w-8 text-left pl-1 pr-2" : "w-8 text-right pr-3"}`}>순위</th>
              <th className="pb-2 pr-3 font-medium">브랜드 / 제품명</th>
              <th className={`pb-2 text-right font-medium ${compact ? "w-10 pr-2" : "w-16 pr-3"}`}>등장</th>
              <th className={`pb-2 text-right font-medium ${compact ? "w-14 pr-1" : "w-20 pr-3"}`}>점유율</th>
              {compact ? null : <th className="pb-2 font-medium">점유율 분포</th>}
              {compact || hideSubject ? null : <th className="pb-2 font-medium w-16">분류</th>}
            </tr>
          </thead>
          <tbody>
            {rowsToRender.map((r) => (
              <BrandRow key={`${r.rank}-${r.brand}`} brand={brand} row={r} topShare={topShare} compact={compact} hideSubject={hideSubject} />
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function BrandRow({ brand, row, topShare, compact = false, hideSubject = false }: { brand: string; row: NeutralBrandRow; topShare: number; compact?: boolean; hideSubject?: boolean }) {
  const router = useRouter();
  const barWidth = topShare > 0 ? clampPct((row.share / topShare) * 100) : 0;
  const barColor = row.is_ours
    ? "bg-teal-500"
    : row.is_known_competitor
    ? "bg-rose-500"
    : "bg-ink-400 dark:bg-ink-500";
  const avatarColor = row.is_ours
    ? "bg-teal-500"
    : row.is_known_competitor
    ? "bg-rose-500"
    : "bg-ink-400 dark:bg-ink-600";
  const subjColor = row.is_ours
    ? SUBJ_OURS
    : row.is_known_competitor
    ? SUBJ_COMP
    : SUBJ_NONE;
  const subjLabel = row.is_ours ? "우리" : row.is_known_competitor ? "경쟁사" : "기타";
  const rowHighlight = row.is_ours ? "bg-teal-50 dark:bg-teal-900/20" : "";

  const linkHref = row.is_ours
    ? `/${brand}/diagnosis?tab=BRAND_ONLY`
    : row.is_known_competitor
    ? `/${brand}/diagnosis?tab=COMP_ONLY`
    : `/${brand}/prompts?q=${encodeURIComponent(row.brand)}`;

  return (
    <tr
      onClick={() => router.push(linkHref)}
      className={`border-t border-ink-100 dark:border-ink-800 cursor-pointer hover:bg-ink-100/40 dark:hover:bg-ink-800/40 transition ${rowHighlight}`}
    >
      <td
        className={`tabular-nums ${compact ? "py-2.5 text-left pl-1 pr-2" : "py-2.5 text-right pr-3"} ${
          row.is_ours ? "text-teal-700 dark:text-teal-400" : "text-ink-400 dark:text-ink-500"
        }`}
      >
        {row.rank}
      </td>
      <td className={compact ? "py-2.5 pr-2 overflow-hidden truncate whitespace-nowrap" : "py-2.5 pr-3"}>
        <span className={`${compact ? "flex min-w-0" : "inline-flex"} items-center ${compact ? "gap-2" : "gap-2.5"}`}>
          <span
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[10px] font-bold text-white ${avatarColor}`}
          >
            {row.brand.slice(0, 1)}
          </span>
          <Link
            href={linkHref}
            className={`${compact ? "min-w-0 truncate block" : ""} ${
              row.is_ours
                ? "font-semibold text-teal-700 dark:text-teal-400"
                : "font-medium text-ink-900 dark:text-ink-50"
            }`}
            title={row.brand}
          >
            {row.brand}
          </Link>
        </span>
      </td>
      <td className={`text-right tabular-nums text-ink-700 dark:text-ink-200 ${compact ? "py-2.5 pr-2" : "py-2.5 pr-3"}`}>
        {num(row.hit_count)}
      </td>
      <td
        className={`text-right tabular-nums font-medium ${compact ? "py-2.5 pr-1" : "py-2.5 pr-3"} ${
          row.is_ours ? "text-teal-700 dark:text-teal-400" : "text-ink-900 dark:text-ink-50"
        }`}
      >
        {pct(row.share)}
      </td>
      {compact ? null : (
        <td className="py-2.5 pr-3">
          <div className="h-2 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
            <div className={`h-full ${barColor}`} style={{ width: `${barWidth}%` }} />
          </div>
        </td>
      )}
      {compact || hideSubject ? null : (
        <td className="py-2.5">
          <span
            className="rounded-md px-1.5 py-0.5 text-[11px] font-medium"
            style={{ color: subjColor, background: `${subjColor}1f` }}
          >
            {subjLabel}
          </span>
        </td>
      )}
    </tr>
  );
}
