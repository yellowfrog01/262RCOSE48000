"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import { ChannelBars } from "@/components/sources/ChannelBars";
import { DomainRankList } from "@/components/sources/DomainRankList";
import type { CitationBucket, CitationDomainRow } from "@/lib/citations";

// 개요 페이지의 "인용 출처 핵심" — 인용 출처 탭의 채널 막대(인용출처 그래프)와
// 도메인 순위를 가로로 나란히 노출. 체인시프트 클론 개요의 인용 출처 섹션 레이아웃 차용
// (그래프 col-span 작게 + 도메인 순위 col-span 크게). 채널 막대 클릭 시 도메인 순위가 함께 필터됨.
export function CitationDigest({
  brand,
  brandName,
  buckets,
  domains,
}: {
  brand: string;
  brandName: string;
  buckets: CitationBucket[];
  domains: CitationDomainRow[];
}) {
  const [channelFilter, setChannelFilter] = useState<string | null>(null);

  return (
    <section>
      <div className="mb-3">
        <h2 className="text-[16px] font-bold tracking-tight text-ink-900">인용 출처 핵심</h2>
        <p className="mt-0.5 text-[12px] text-ink-500">
          AI가 답변을 만들 때 주로 인용한 출처입니다 — 채널을 누르면 옆 도메인 순위가 함께 필터됩니다.
        </p>
      </div>

      <div className="grid gap-5 lg:min-h-[390px] lg:grid-cols-12">
        <Card padding="md" className="flex h-full flex-col lg:col-span-5">
          <div className="mb-3 text-[15px] font-bold text-ink-900">인용 출처 유형</div>
          <div className="flex-1">
            <ChannelBars buckets={buckets} selected={channelFilter} onSelect={setChannelFilter} fill />
          </div>
        </Card>

        <Card padding="md" className="h-full lg:col-span-7">
          <div className="mb-3 text-[15px] font-bold text-ink-900">도메인 순위</div>
          <DomainRankList
            brand={brand}
            brandName={brandName}
            domains={domains}
            typeFilter={channelFilter}
            onTypeFilter={setChannelFilter}
            scrollRows={7}
            rowHref={(d) => `/${brand}/sources?domain=${encodeURIComponent(d)}`}
          />
        </Card>
      </div>
    </section>
  );
}
