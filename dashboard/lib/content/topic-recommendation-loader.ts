import { loadContentOpportunities } from "./opportunities";
import { loadContentKnowledge } from "./knowledge";
import { getValueAxes } from "../value-axes";
import { resolveValueAxes } from "../value-axes/contracts";
import type { loadBrandData } from "../report/data";
import type { ContentItem } from "./contracts";
import {
  buildTopicRecommendations,
  topicKnowledgeFromContentContext,
  type TopicRecommendation,
} from "./topic-opportunities";

/**
 * 콘텐츠 워크스페이스와 서비스 홈이 함께 쓰는 토픽 추천 로더.
 * 근거(기회 산출물·인용·KB) 로드 실패는 해당 신호만 빠진 추천으로 강등된다.
 */
export async function loadTopicRecommendations(args: {
  brand: string;
  brandName: string;
  brandCategory: string;
  brandUrl: string;
  brandKeywords: string[];
  competitors: Array<{ name: string; keywords: string[]; domains: string[] }>;
  brandData: NonNullable<Awaited<ReturnType<typeof loadBrandData>>>;
  contentItems: ContentItem[];
  maxResults?: number;
  allowComparisonTitles?: boolean;
}): Promise<TopicRecommendation[]> {
  const promptTexts = new Map(
    args.brandData.byPrompt.map(
      (row) => [row.prompt_id, row.prompt_text] as const,
    ),
  );
  const [opportunityResult, knowledgeResult, valueAxesResult] = await Promise.allSettled([
    loadContentOpportunities(
      args.brandData.dir,
      promptTexts,
      {
        name: args.brandName,
        keywords: args.brandKeywords,
        domains: args.brandUrl ? [args.brandUrl] : [],
      },
      args.competitors,
    ),
    loadContentKnowledge(args.brand),
    getValueAxes(args.brand),
  ]);
  if (opportunityResult.status === "rejected") {
    console.error(
      "[topic-recommendations] opportunity evidence unavailable",
      opportunityResult.reason,
    );
  }
  if (knowledgeResult.status === "rejected") {
    console.error(
      "[topic-recommendations] knowledge unavailable",
      knowledgeResult.reason,
    );
  }

  return buildTopicRecommendations({
    brandName: args.brandName,
    brandCategory: args.brandCategory,
    byPrompt: args.brandData.byPrompt,
    citationSummary: args.brandData.citationSummary,
    opportunityData:
      opportunityResult.status === "fulfilled"
        ? opportunityResult.value
        : null,
    existingContent: args.contentItems,
    knowledge:
      knowledgeResult.status === "fulfilled"
        ? topicKnowledgeFromContentContext(knowledgeResult.value.context)
        : undefined,
    maxResults: args.maxResults ?? 3,
    allowComparisonTitles: args.allowComparisonTitles,
    valueAxisLabels:
      valueAxesResult.status === "fulfilled"
        ? Object.fromEntries(
            resolveValueAxes(valueAxesResult.value).map((axis) => [
              axis.id,
              axis.label,
            ]),
          )
        : undefined,
  });
}
