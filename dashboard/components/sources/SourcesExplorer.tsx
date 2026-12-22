"use client";

import { useState } from "react";
import { Card } from "@/components/primitives/Card";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { ChannelBars } from "@/components/sources/ChannelBars";
import { SourceHeatmap } from "@/components/sources/SourceHeatmap";
import { DomainTrendChart } from "@/components/sources/DomainTrendChart";
import { DomainRankList } from "@/components/sources/DomainRankList";
import { ContentTypeDonut } from "@/components/sources/ContentTypeDonut";
import { CeoAxisCitationSection } from "@/components/ceo/CeoAxisCitationSection";
import type { CitationBucket, CitationDomainRow, CitationPattern } from "@/lib/citations";
import type { CeoCitationBattlefield } from "@/lib/ceo-home/citation-battlefield";
import type { CitationTrendPoint } from "@/lib/trends/citation";

// ① 어디서 + ② 무엇을 — 모두 '선택된 채널' 필터를 공유.
// 막대 클릭/드롭다운 어디서 바꿔도 추이·도메인 순위·콘텐츠 유형이 함께 필터됨.
export function SourcesExplorer({
  buckets,
  domains,
  trend,
  brandTrend,
  oursBrand,
  competitors,
  brand,
  brandName,
  patterns,
  battlefield = null,
  openDomain = null,
}: {
  buckets: CitationBucket[];
  domains: CitationDomainRow[];
  trend: CitationTrendPoint[];
  brandTrend: CitationTrendPoint[];
  oursBrand: string | null;
  competitors: string[];
  brand: string;
  brandName: string;
  patterns: CitationPattern[];
  battlefield?: CeoCitationBattlefield | null;
  openDomain?: string | null;
}) {
  const [channelFilter, setChannelFilter] = useState<string | null>(null);
  // 히트맵에서 주체(우리/경쟁사) 클릭 → 도메인 순위를 그 주체로 필터.
  const [subjectFilter, setSubjectFilter] = useState<string | null>(null);
  const domainMeta: Record<string, { bucketKey: string; bucketLabel: string }> = Object.fromEntries(
    domains.map((d) => [d.domain, { bucketKey: d.bucketKey, bucketLabel: d.bucketLabel }]),
  );
  // 콘텐츠 유형 카드 채널 필터 옵션 — 인용 있는 채널만, 많은 순.
  const channelOptions = buckets
    .filter((b) => b.count > 0)
    .sort((a, b) => b.count - a.count)
    .map((b) => ({ key: b.key, label: b.label }));

  return (
    <div className="space-y-5">
      {/* 채널 막대 + 콘텐츠 유형 도넛 — 나란히 (채널 클릭 → 옆 도넛 즉시 갱신) */}
      <div className="grid gap-5 lg:h-[420px] lg:grid-cols-12">
        <Card padding="md" className="h-full lg:col-span-7">
          <div className="mb-3 flex items-center gap-2">
            <span className="text-[15px] font-bold text-ink-900">인용 출처</span>
          </div>
          <ChannelBars
            buckets={buckets}
            selected={channelFilter}
            onSelect={setChannelFilter}
          />
        </Card>

          <Card padding="md" className="flex h-full flex-col lg:col-span-5">
            <ContentTypeDonut
              patterns={patterns}
              channelFilter={channelFilter}
              onChannelFilter={setChannelFilter}
              channelOptions={channelOptions}
            />
          </Card>
      </div>

      {/* 인용 추이 — 풀폭 (도메인별 / 브랜드별 토글) */}
        <Card padding="md" className="min-h-[345px]">
          <DomainTrendChart
            points={trend}
            domainMeta={domainMeta}
            typeFilter={channelFilter}
            onTypeFilter={setChannelFilter}
            brandPoints={brandTrend}
            oursBrand={oursBrand}
          />
        </Card>

      {/* 가치 축별 인용 점유 — 축 태그(v8) 있는 산출물에서만 */}
      {battlefield && battlefield.rows.length > 0 ? (
        <Card padding="md">
          <CeoAxisCitationSection battlefield={battlefield} />
        </Card>
      ) : null}

      {/* 출처 × 주체 히트맵 — 풀폭. 누가 어느 출처를 점유하는지 한눈에 */}
      {competitors.length > 0 ? (
        <Card padding="md" className="min-h-[240px]">
          <SourceHeatmap
            buckets={buckets}
            competitors={competitors}
            selectedSubject={subjectFilter}
            onSelectSubject={setSubjectFilter}
          />
        </Card>
      ) : (
        <DataSlotPlaceholder
          title="인용 출처 히트맵"
          message="등록 경쟁사의 인용 주체 데이터가 아직 없습니다. 경쟁사가 추가되거나 인용이 관측되면 이 위치에 비교표가 표시됩니다."
          className="min-h-[240px]"
        />
      )}

      {/* 도메인 순위 — 맨 아래 */}
      <Card padding="md">
        <div className="mb-3 text-[15px] font-bold text-ink-900">도메인 순위</div>
        <DomainRankList brand={brand} brandName={brandName} domains={domains} typeFilter={channelFilter} onTypeFilter={setChannelFilter} subjectFilter={subjectFilter} onClearSubject={() => setSubjectFilter(null)} initialOpenDomain={openDomain} />
      </Card>
    </div>
  );
}
