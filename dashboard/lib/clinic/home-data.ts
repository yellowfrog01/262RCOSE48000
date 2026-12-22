/**
 * 병원 홈 데이터 조립(서버 전용). 글·홈페이지 수정·확인 요청 모두 채운다.
 */
import { cache } from "react";
import { loadBrandData } from "../report/data";
import { getOnboardingState } from "../onboarding";
import { loadClinicContentCount } from "./content-confirm";
import { loadSiteFixesOpenCount } from "./site-fixes-store";
import { loadClinicContentStatus } from "./content-status-store";
import type { ClinicContentStatus } from "./content-status";
import { collectTodoCounts, type ClinicTodoCounts, type TodoLoaders } from "./todo-counts";
import { loadMonthlySummaries } from "./monthly-loader";
import type { MonthlySummary } from "./monthly-metrics";

const liveTodoLoaders: TodoLoaders = {
  contentToPost: (brand) => loadClinicContentCount(brand),
  siteFixesOpen: (brand) => loadSiteFixesOpenCount(brand),
  // 질문 확인(prompts_review)은 병원이 확인해야 넘어간다. 상태를 못 읽으면 null.
  needsConfirm: async (brand) => {
    const view = await getOnboardingState(brand);
    return view ? view.status === "prompts_review" : null;
  },
};

export type { ClinicTodoCounts };

/** 할 일 집계(실제 저장소). 규칙은 todo-counts.ts. */
export function loadClinicTodoCounts(brand: string): Promise<ClinicTodoCounts | null> {
  return collectTodoCounts(brand, liveTodoLoaders);
}

/** 요청 안에서 한 번만 읽는다(홈·진단 화면이 같은 요청에서 공유). */
export const loadClinicBrandData = cache((brand: string) =>
  loadBrandData(brand, null, null, { includeCitationSummary: false, includeParsedEnrichment: false }),
);

export interface ClinicHomeData {
  brandName: string;
  /** 최신순. [0] 이 이번 달 */
  months: MonthlySummary[];
  todos: ClinicTodoCounts | null;
  /** 이번 달 글 상태(생성 전·중·보류·완료). 못 읽으면 null */
  contentStatus: ClinicContentStatus | null;
}

export async function loadClinicHomeData(brand: string, monthCount = 3): Promise<ClinicHomeData | null> {
  const [data, months, todos, contentStatus] = await Promise.all([
    loadClinicBrandData(brand),
    loadMonthlySummaries(brand, monthCount),
    loadClinicTodoCounts(brand),
    loadClinicContentStatus(brand),
  ]);
  if (!data) return null;
  return { brandName: data.summary?.brand_name ?? brand, months, todos, contentStatus };
}
