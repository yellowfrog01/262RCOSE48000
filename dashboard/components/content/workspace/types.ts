import type { GeoScoringContext } from "@/lib/content/geo-score";
import type { ContentApprovalView, ContentLength, ContentStatus, ContentTargetPrompt, ContentTargetView, ContentType, ContentViewItem } from "@/lib/content/contracts";
import type { ContentItemAttribution } from "@/lib/content/attribution";
import type { ContentProvenance } from "@/lib/content/provenance";
import type { TargetPromptOption } from "@/components/content/TargetAttributionPanel";
import type { ContentExecutionCapabilities } from "@/lib/content/execution-contracts";
import type { TopicRecommendation as ContentRecommendation } from "@/lib/content/topic-opportunities";

/** 가치 축 표시용 최소 정보 — 정의는 lib/value-axes/contracts, 성적은 서버 계산. */
export interface WorkspaceValueAxis {
  id: string;
  label: string;
  kind: "universal" | "brand";
  /** 축의 현재 성적 한 줄 (예: "중립 추천 2/40회") — 없으면 "" */
  metric: string;
  weak: boolean;
}

export interface ContentWorkspaceProps {
  brand: string;
  brandName: string;
  brandUrl: string | null;
  valueAxes: WorkspaceValueAxis[];
  initialItems: ContentViewItem[];
  storageAvailable: boolean;
  canManage: boolean;
  recommendations: ContentRecommendation[];
  execution: ContentExecutionCapabilities;
  scoring: GeoScoringContext;
  initialTargets: Record<string, ContentTargetView[]>;
  attribution: Record<string, ContentItemAttribution>;
  attributionReady: boolean;
  promptOptions: TargetPromptOption[];
  approval: ContentApprovalView;
  provenance: Record<string, ContentProvenance>;
}

/** "scheduled" = 고객 화면에서 review+approved 를 접은 "발행 예정" 필터. */
export type Filter = "all" | "scheduled" | ContentStatus;
export type DetailMode = "preview" | "edit" | "meta" | "provenance";
export type PublicationTargetCapability =
  ContentExecutionCapabilities["publication_targets"][number];
export type PublicationAttemptCapability =
  ContentExecutionCapabilities["publication_attempts"][number];

export interface EditableContent {
  title: string;
  topic: string;
  content_type: ContentType;
  length: ContentLength;
  goal: string;
  summary: string;
  body_markdown: string;
  target_axis: string;
  meta_title: string;
  meta_description: string;
  slug: string;
  published_url: string;
}

export interface CreateForm {
  title: string;
  topic: string;
  content_type: ContentType;
  length: ContentLength;
  goal: string;
  target_axis: string;
  target_prompts: ContentTargetPrompt[];
}
