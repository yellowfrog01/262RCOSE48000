"use client";

import {
  Radar,
  RadarChart,
  PolarGrid,
  PolarAngleAxis,
  PolarRadiusAxis,
  ResponsiveContainer,
  Legend,
  Tooltip,
} from "recharts";
import { ENGINE_LABELS, ENGINE_ORDER, type EngineCode } from "@/lib/engines";

export interface EngineMetrics {
  mention: number;
  positive: number;
  exposure: number;
  win: number;
}

export interface EngineRadarEntry {
  engine: EngineCode;
  metrics: EngineMetrics;
}

/** 레이더는 축이 3개 미만이면 면이 생기지 않아 의미가 없다. */
export const MIN_RADAR_ENGINES = 3;

/**
 * 엔진 비교 레이더. 축 = 데이터가 있는 엔진만(호출부가 걸러서 넘긴다), 순서는 ENGINE_ORDER.
 * 데이터가 있는 엔진이 MIN_RADAR_ENGINES 미만이면 렌더하지 않는다.
 */
export function EngineRadarChart({ engines }: { engines: EngineRadarEntry[] }) {
  const ordered = ENGINE_ORDER.flatMap((code) => engines.filter((entry) => entry.engine === code));
  if (ordered.length < MIN_RADAR_ENGINES) return null;
  const chartData = ordered.map(({ engine, metrics }) => ({
    engine: ENGINE_LABELS[engine],
    "중립 언급률": metrics.mention,
    "브랜드 긍정률": metrics.positive,
    "대안 노출률": metrics.exposure,
    "H2H 승률": metrics.win,
    fullMark: 100,
  }));

  return (
    <div className="rounded-2xl border border-hairline bg-surface p-6 shadow-sm">
      <div className="mb-4">
        <h3 className="text-[15px] font-bold text-ink-900 dark:text-ink-50">{ordered.length}대 엔진 성과 비교</h3>
        <p className="text-[11px] text-ink-500">엔진별 축에서 진단 유형별 성과를 비교합니다.</p>
      </div>

      <div className="h-[320px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <RadarChart cx="50%" cy="50%" outerRadius="80%" data={chartData}>
            <PolarGrid stroke="#e4e4e7" />
            <PolarAngleAxis dataKey="engine" tick={{ fill: "#71717a", fontSize: 11 }} />
            <PolarRadiusAxis angle={30} domain={[0, 100]} tick={{ fill: "#a1a1aa", fontSize: 10 }} />
            
            <Radar
              name="중립 언급률"
              dataKey="중립 언급률"
              stroke="#0f766e"
              fill="#0f766e"
              fillOpacity={0.15}
            />
            <Radar
              name="브랜드 긍정률"
              dataKey="브랜드 긍정률"
              stroke="#d97706"
              fill="#d97706"
              fillOpacity={0.1}
            />
            <Radar
              name="대안 노출률"
              dataKey="대안 노출률"
              stroke="#2563eb"
              fill="#2563eb"
              fillOpacity={0.1}
            />
            <Radar
              name="H2H 승률"
              dataKey="H2H 승률"
              stroke="#7c3aed"
              fill="#7c3aed"
              fillOpacity={0.1}
            />
            
            <Tooltip
              contentStyle={{
                backgroundColor: "rgba(255, 255, 255, 0.95)",
                border: "1px solid #e4e4e7",
                borderRadius: "8px",
                fontSize: "12px",
                boxShadow: "0 4px 12px rgba(0,0,0,0.1)",
              }}
            />
            <Legend
              verticalAlign="bottom"
              height={36}
              iconType="circle"
              iconSize={8}
              wrapperStyle={{ fontSize: 11, paddingTop: 10 }}
            />
          </RadarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
