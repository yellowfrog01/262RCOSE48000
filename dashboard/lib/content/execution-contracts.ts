import { z } from "zod";
import type {
  ContentItem,
  ContentLength,
  ContentType,
} from "./contracts";

// v2: 공략 가치 축(target_axis)이 작업 요청에 주입된다.
// v3: 타겟 질문(감사 관측 본문)과 자사 제품 비중 정책이 함께 주입된다.
// v4: 토스뱅크 아티클 스타일 구조(훅·3줄 요약·이모지 섹션·FAQ·이미지 자리·CTA) 강제.
export const CONTENT_PROMPT_VERSION = "content-draft-v5-citable-paragraph";

export const ContentGenerationRequestSchema = z
  .object({
    version: z.number().int().positive(),
    feedback: z.string().trim().min(3).max(5_000).optional(),
  })
  .strict();

export const ContentPublishRequestSchema = z
  .object({
    version: z.number().int().positive(),
    target_id: z.string().uuid(),
  })
  .strict();

export const GeneratedContentDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(1_000),
    body_markdown: z.string().trim().min(200).max(200_000),
  })
  .strict();

export const ContentExecutionUsageSchema = z
  .object({
    provider: z.literal("anthropic"),
    model: z.string().min(1).max(200),
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cost_usd: z.number().nonnegative().nullable(),
  })
  .strict();

export const GitHubMdxTargetConfigSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    branch: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._/-]+$/),
    content_dir: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .regex(/^[A-Za-z0-9._/-]+$/)
      .refine(
        (value) =>
          !value.startsWith("/") &&
          !value.endsWith("/") &&
          !value.split("/").includes(".."),
        "content_dir must be a relative repository path",
      ),
    public_path: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(
        (value) => value.startsWith("/") && value.includes("{slug}"),
        "public_path must be absolute and contain {slug}",
      ),
  })
  .strict();

export const ContentPublicationTargetSchema = z
  .object({
    id: z.string().uuid(),
    brand_slug: z.string().min(1).max(63),
    provider: z.enum(["github_mdx", "wordpress", "manual"]),
    display_name: z.string().min(1).max(200),
    enabled: z.boolean(),
    connection_status: z.enum(["unverified", "verified", "error"]),
    publish_mode: z.enum(["pull_request", "remote_draft", "manual"]),
    public_base_url: z
      .string()
      .url()
      .refine(
        (value) => value.startsWith("https://") || value.startsWith("http://"),
      )
      .nullable(),
    config_json: z.record(z.unknown()),
    credential_ref: z.string().min(1).max(200).nullable(),
    verified_at: z.string().nullable(),
  })
  .strict();

export const ContentPublicationAttemptSchema = z
  .object({
    id: z.string().uuid(),
    brand_slug: z.string().min(1).max(63),
    content_item_id: z.string().uuid(),
    target_id: z.string().uuid(),
    content_version: z.number().int().positive(),
    idempotency_key: z.string().min(1).max(200),
    status: z.enum([
      "running",
      "awaiting_merge",
      "awaiting_deploy",
      "published",
      "failed",
    ]),
    remote_id: z.string().nullable(),
    remote_url: z
      .string()
      .url()
      .refine(
        (value) => value.startsWith("https://") || value.startsWith("http://"),
      )
      .nullable(),
    commit_sha: z.string().nullable(),
    content_sha256: z.string().length(64),
    proposed_public_url: z
      .string()
      .url()
      .refine(
        (value) => value.startsWith("https://") || value.startsWith("http://"),
      )
      .nullable(),
    error_code: z.string().nullable(),
    requested_by: z.string().uuid(),
    started_at: z.string(),
    completed_at: z.string().nullable(),
  })
  .strict();

export type ContentGenerationRequest = z.infer<
  typeof ContentGenerationRequestSchema
>;
export type ContentPublishRequest = z.infer<typeof ContentPublishRequestSchema>;
export type GeneratedContentDraft = z.infer<
  typeof GeneratedContentDraftSchema
>;
export type ContentExecutionUsage = z.infer<
  typeof ContentExecutionUsageSchema
>;
export type GitHubMdxTargetConfig = z.infer<
  typeof GitHubMdxTargetConfigSchema
>;
export type ContentPublicationTarget = z.infer<
  typeof ContentPublicationTargetSchema
>;
export type ContentPublicationAttempt = z.infer<
  typeof ContentPublicationAttemptSchema
>;

export interface ContentExecutionCapabilities {
  ai_generation: {
    available: boolean;
    model: string | null;
    unavailable_reason: "provider_not_configured" | "storage_not_ready" | null;
  };
  publication_targets: Array<{
    id: string;
    provider: ContentPublicationTarget["provider"];
    display_name: string;
    ready: boolean;
    credential_configured: boolean;
    connection_status: ContentPublicationTarget["connection_status"];
    publish_mode: ContentPublicationTarget["publish_mode"];
  }>;
  publication_attempts: Array<{
    id: string;
    content_item_id: string;
    target_id: string;
    content_version: number;
    status: ContentPublicationAttempt["status"];
    remote_url: string | null;
    proposed_public_url: string | null;
    started_at: string;
  }>;
}

export class GeneratedContentSafetyError extends Error {
  readonly code = "generated_content_failed_safety_check";

  constructor(readonly reason: string) {
    super(`generated content failed safety check: ${reason}`);
    this.name = "GeneratedContentSafetyError";
  }
}

function normalizeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

/**
 * The dashboard preview escapes text, but publication targets can render MDX.
 * Reject raw HTML/JSX and allow only internal paths or evidence URLs supplied
 * by the server-side brand knowledge packet.
 */
export function assertSafeGeneratedMarkdown(
  markdown: string,
  allowedExternalUrls: readonly string[],
  // 콘텐츠 이미지 스토리지 공개 URL 접두사. 지정하면 그 origin 아래 이미지만
  // 예외로 허용한다(운영자가 이미지 자리에 업로드한 파일). 미지정(null/undefined)
  // 이면 기존과 동일하게 모든 마크다운 이미지를 거부한다 — LLM 생성 직후 검사
  // 시점에는 이미지 자리가 아직 플레이스홀더(〔이미지: 캡션〕)라 이미지 문법이
  // 나타날 이유가 없다.
  allowedImageUrlPrefix?: string | null,
): void {
  // "<"는 태그 시작 형태(<tag, </tag, <!--, <?)일 때만 위험하다. 인용문(> ...)이나
  // "1<2" 같은 프로즈는 태그를 만들 수 없으므로 허용 — 전면 금지는 모델이 쓴
  // 정상 마크다운(블록 인용)까지 기각시켜 생성이 계속 실패한다.
  if (/<\s*\/?[a-zA-Z!?]/.test(markdown)) {
    throw new GeneratedContentSafetyError("raw_html");
  }
  if (/^\s*(?:import|export)\s/m.test(markdown)) {
    throw new GeneratedContentSafetyError("mdx_module");
  }
  if (/[{}]/.test(markdown)) {
    throw new GeneratedContentSafetyError("mdx_expression");
  }

  // 이미지는 원칙적으로 금지. allowedImageUrlPrefix 아래 URL만 예외로 통과시키고,
  // 통과한 구간은 뒤따르는 일반 링크 검사(같은 `[...](...)` 문법과 겹친다)에서
  // 제외하기 위해 sanitized 사본에서 제거한다.
  const imagePrefix = allowedImageUrlPrefix?.replace(/\/$/, "") || null;
  const imagePattern = /!\[[^\]\n]*]\s*\(([^)\n]*)\)/g;
  let sanitized = markdown;
  for (const match of markdown.matchAll(imagePattern)) {
    const href = match[1]?.trim() ?? "";
    const normalized = normalizeUrl(href);
    const isAllowedImage =
      imagePrefix && normalized && normalized.startsWith(imagePrefix);
    if (!isAllowedImage) {
      throw new GeneratedContentSafetyError("markdown_image");
    }
    sanitized = sanitized.replace(match[0], "");
  }

  if (
    /^\s*\[[^\]\n]+]:\s*\S+/m.test(sanitized) ||
    /\[[^\]\n]*]\s*\[[^\]\n]*]/.test(sanitized)
  ) {
    throw new GeneratedContentSafetyError("reference_link");
  }

  const allowed = new Set(
    allowedExternalUrls
      .map(normalizeUrl)
      .filter((value): value is string => Boolean(value)),
  );
  const linkPattern = /\[[^\]\n]*]\(([^)\n]*)\)/g;
  for (const match of sanitized.matchAll(linkPattern)) {
    const href = match[1]?.trim() ?? "";
    if (/^\/(?!\/)/.test(href)) continue;
    const normalized = normalizeUrl(href);
    if (!normalized || !allowed.has(normalized)) {
      throw new GeneratedContentSafetyError("unapproved_link");
    }
  }

  // GFM renderers can turn a bare URL into a link even without []().
  const bareUrlPattern = /https?:\/\/[^\s<>()\]]+/g;
  for (const match of sanitized.matchAll(bareUrlPattern)) {
    const normalized = normalizeUrl(match[0]);
    if (!normalized || !allowed.has(normalized)) {
      throw new GeneratedContentSafetyError("unapproved_link");
    }
  }
}

export function contentPublicationSlug(
  item: Pick<ContentItem, "id" | "content_type">,
): string {
  const id = item.id.replace(/-/g, "").slice(0, 12).toLowerCase();
  return `${item.content_type}-${id}`;
}

const TYPE_LABEL: Record<ContentType, string> = {
  guide: "가이드",
  comparison: "비교",
  faq: "FAQ",
  case: "사례",
  care: "관리법",
};

const LENGTH_LABEL: Record<ContentLength, string> = {
  short: "짧은 글",
  medium: "보통 글",
  long: "심층 글",
};

export function serializeContentMdx(
  item: Pick<
    ContentItem,
    | "id"
    | "title"
    | "summary"
    | "body_markdown"
    | "content_type"
    | "length"
    | "meta_title"
    | "meta_description"
    | "slug"
  >,
  brandName: string,
  publishedAt: string,
): { slug: string; mdx: string } {
  // 운영자가 정한 슬러그·메타가 정본, 비어 있으면 자동 슬러그와 요약으로 파생.
  // title 은 페이지 제목(H1)이므로 유지하고, meta_title 은 별도 키로 내린다.
  const slug = item.slug || contentPublicationSlug(item);
  const frontmatter = [
    "---",
    `title: ${JSON.stringify(item.title)}`,
    ...(item.meta_title
      ? [`meta_title: ${JSON.stringify(item.meta_title)}`]
      : []),
    `slug: ${JSON.stringify(slug)}`,
    `description: ${JSON.stringify(item.meta_description || item.summary)}`,
    `published_at: ${JSON.stringify(publishedAt)}`,
    `author: ${JSON.stringify(brandName)}`,
    `category: ${JSON.stringify(TYPE_LABEL[item.content_type])}`,
    `tags: [${JSON.stringify(TYPE_LABEL[item.content_type])}, ${JSON.stringify(
      LENGTH_LABEL[item.length],
    )}]`,
    `tldr: ${JSON.stringify(item.summary)}`,
    "---",
    "",
  ].join("\n");
  return { slug, mdx: `${frontmatter}${item.body_markdown.trim()}\n` };
}
