// AI 검색 유입 계약 — 클라이언트 공유 (서버 전용 의존 금지).
import { z } from "zod";

/**
 * AI 검색 유입 데이터 계약 — 소스(GA4/서치 콘솔/자체 측정)가 무엇이든
 * 이 파일(results/ai_traffic.json) 하나로 사장님 홈에 꽂힌다.
 * 수집기가 어느 소스를 먼저 연결하든 화면은 바뀌지 않는다.
 *
 * 원칙: 여기 숫자는 "확인된 AI 유입"(하한선)이다 — referral 미표기 유입은
 * 잡히지 않으므로 실제는 이보다 많다. UI 문구도 그 프레임을 유지한다.
 */

export const AI_TRAFFIC_SOURCES = [
  {
    key: "gsc",
    label: "구글 서치 콘솔",
    kind: "exposure",
    pending: "구글 AI 검색 노출 데이터를 회차마다 반영합니다.",
  },
  {
    key: "ga4",
    label: "구글 애널리틱스 (GA4)",
    kind: "traffic",
    pending: "GA4에 조회 계정을 초대해 주시면 연결됩니다.",
  },
  {
    key: "server",
    label: "자체 측정 (사이트 삽입)",
    kind: "traffic",
    pending: "사이트에 측정 코드를 설치하면 연결됩니다.",
  },
] as const;

export type AiTrafficSourceKey = (typeof AI_TRAFFIC_SOURCES)[number]["key"];

const SourceStateSchema = z
  .object({
    connected: z.boolean().default(false),
    note: z.string().default(""),
  })
  .partial({ note: true });

const WeeklyPointSchema = z.object({
  /** 주 시작일 라벨, 예: "6/30" */
  label: z.string().min(1),
  visitors: z.number().nonnegative(),
  /** 같은 기간 전체 활성 사용자 (GA4 activeUsers, 비중 계산용, 모르면 생략) */
  total_visitors: z.number().nonnegative().nullable().default(null),
});

export const AiTrafficSchema = z.object({
  updated_at: z.string().default(""),
  sources: z
    .object({
      ga4: SourceStateSchema.default({ connected: false }),
      gsc: SourceStateSchema.default({ connected: false }),
      server: SourceStateSchema.default({ connected: false }),
    })
    .default({}),
  weekly: z.array(WeeklyPointSchema).default([]),
  /** 구글 AI 검색(AI Overviews·AI Mode) 노출 — 클릭 전 단계, 방문과 합산 금지. */
  impressions_weekly: z
    .array(z.object({ label: z.string().min(1), impressions: z.number().nonnegative() }))
    .default([]),
  /** AI 답변에 실린 우리 페이지 (GSC 페이지 차원) — 노출 단계의 귀속 증거. */
  impressions_pages: z
    .array(z.object({ url: z.string().min(1), impressions: z.number().nonnegative() }))
    .default([]),
  platforms: z
    .array(z.object({ name: z.string().min(1), visitors: z.number().nonnegative() }))
    .default([]),
  landing_pages: z
    .array(z.object({ url: z.string().min(1), visitors: z.number().nonnegative() }))
    .default([]),
});

export type AiTraffic = z.infer<typeof AiTrafficSchema>;

export function anySourceConnected(traffic: AiTraffic | null): boolean {
  if (!traffic) return false;
  return Object.values(traffic.sources).some((source) => source.connected);
}

export function exposureConnected(traffic: AiTraffic | null): boolean {
  return Boolean(traffic?.sources.gsc.connected) && (traffic?.impressions_weekly.length ?? 0) > 0;
}

export function trafficConnected(traffic: AiTraffic | null): boolean {
  if (!traffic) return false;
  return traffic.sources.ga4.connected || traffic.sources.server.connected;
}
