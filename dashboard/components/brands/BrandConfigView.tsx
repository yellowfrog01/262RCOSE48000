import type { BrandConfig, RecommendedCompetitor } from "@/lib/report/data";
import { BrandTrackingGrid } from "./BrandTrackingGrid";
import { CompetitorRecommendations } from "./CompetitorRecommendations";
import { OwnBrandPanel } from "./OwnBrandPanel";
import { ValueAxisPanel } from "./ValueAxisPanel";

export function BrandConfigView({
  brand,
  config,
  recommendations = [],
}: {
  brand: string;
  config: BrandConfig;
  recommendations?: RecommendedCompetitor[];
}) {
  return (
    <div className="space-y-6">
      {/* 우리 브랜드 — 화면 상단을 채우는 히어로 + 추적 키워드 에디터 */}
      <OwnBrandPanel brand={brand} config={config} />

      {/* 가치 축 — 질문셋·축별 성적표·콘텐츠 공략 축의 뼈대 */}
      <ValueAxisPanel
        brand={brand}
        initialValueAxes={config.value_axes}
        initialWeights={config.value_axis_weights}
      />

      {/* 경쟁사 */}
      <div>
        <div className="mb-3">
          <h2 className="text-[16px] font-bold tracking-tight text-ink-900">
            경쟁사 <span className="text-ink-400 tabular-nums">{config.competitors.length}</span>
          </h2>
        </div>
        <BrandTrackingGrid brand={brand} config={config} scope="competitors" />
      </div>

      {/* 경쟁사 추천 — audit 에서 자주 나왔지만 미등록된 브랜드 */}
      <CompetitorRecommendations brand={brand} recommendations={recommendations} />
    </div>
  );
}
