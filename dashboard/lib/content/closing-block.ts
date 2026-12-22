import { contentPublicationSlug } from "./execution-contracts";
import type { ContentItem } from "./contracts";
import type { ProductPolicy } from "./planning";
import { listContentItems } from ".";

/**
 * 콘텐츠 마무리 블록 — CTA 카드·관련 글·작성 기준일·면책. LLM이 쓰지 않고
 * 서버가 결정론적으로 조립해 본문 뒤에 붙인다(생성 완료 후 부착).
 *
 * LLM에 맡기지 않는 이유: 날짜·관련 글 링크는 사실이라 모델이 지어내면 안
 * 되고, CTA는 제품 비중 정책(ctaMax=0)을 넘으면 안 된다 — 코드로 강제하는
 * 편이 QA 하드게이트보다 근본적이다.
 */

export interface RelatedContentLink {
  title: string;
  slug: string;
}

const GENERIC_DISCLAIMER =
  "이 콘텐츠는 정보 제공을 목적으로 작성되었으며, 실제 결정 전 전문가와의 상담을 권장합니다.";

function formatKoreanDate(date: Date): string {
  return `${date.getFullYear()}년 ${date.getMonth() + 1}월 ${date.getDate()}일`;
}

/**
 * 같은 브랜드의 승인·발행된 다른 콘텐츠 중 관련 글 후보를 고른다.
 * 같은 공략 축을 우선하고, 없으면 최근 수정 순으로 채운다. 순수 조회 —
 * 저장소 미구성이면 빈 배열(글이 CTA 없이도 자연스럽게 끝나야 하므로).
 */
export async function pickRelatedContentLinks(args: {
  brand: string;
  excludeItemId: string;
  targetAxis?: string;
  limit?: number;
}): Promise<RelatedContentLink[]> {
  const limit = args.limit ?? 3;
  const result = await listContentItems(args.brand);
  if (!result.availability) return [];

  const candidates = result.items.filter(
    (item) =>
      item.id !== args.excludeItemId &&
      (item.status === "approved" || item.status === "published") &&
      item.title.trim().length > 0,
  );
  const sorted = [...candidates].sort((a, b) => {
    const aMatch = args.targetAxis && a.target_axis === args.targetAxis ? 1 : 0;
    const bMatch = args.targetAxis && b.target_axis === args.targetAxis ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;
    return b.updated_at.localeCompare(a.updated_at);
  });

  return sorted.slice(0, limit).map((item) => ({
    title: item.title,
    slug: item.slug || contentPublicationSlug(item),
  }));
}

export function buildClosingBlock(args: {
  brandName: string;
  officialUrl: string | null;
  productPolicy: ProductPolicy | null;
  relatedItems: readonly RelatedContentLink[];
  generatedAt: Date;
}): string {
  const lines: string[] = ["", "---", ""];

  const ctaAllowed =
    Boolean(args.officialUrl) &&
    (!args.productPolicy || args.productPolicy.maxPercent > 0);
  lines.push("## 더 알아보기", "");
  if (ctaAllowed) {
    lines.push(
      `${args.brandName}에 대해 더 궁금하다면 공식 사이트에서 확인해 보세요.`,
      "",
      `[${args.brandName} 공식 사이트 바로가기](${args.officialUrl})`,
    );
  } else {
    lines.push("더 궁금한 점이 있다면 관련 분야 전문가와 상담해 보는 것을 권장해요.");
  }
  lines.push("");

  if (args.relatedItems.length > 0) {
    lines.push("## 함께 보면 좋은 글", "");
    for (const related of args.relatedItems) {
      lines.push(`- [${related.title}](/${related.slug})`);
    }
    lines.push("");
  }

  lines.push(
    `작성 기준: ${formatKoreanDate(args.generatedAt)}`,
    "",
    GENERIC_DISCLAIMER,
  );

  return lines.join("\n");
}

/** appendClosingBlock 의 역. 저장본에서 본문과 마무리 블록을 나눈다. 블록이 없으면 전부 본문이다. */
export function splitClosingBlock(stored: string): { body: string; closing: string } {
  const at = stored.lastIndexOf("\n---\n\n## 더 알아보기");
  if (at < 0) return { body: stored, closing: "" };
  return { body: stored.slice(0, at).trimEnd(), closing: stored.slice(at) };
}

/** 본문 뒤에 마무리 블록을 붙인다. 순수 문자열 조합. */
export function appendClosingBlock(bodyMarkdown: string, closingBlock: string): string {
  return `${bodyMarkdown.trimEnd()}\n${closingBlock}\n`;
}
