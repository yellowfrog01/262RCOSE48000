import type { SourceAffiliation } from "./source-affiliation";

export interface CitationFacet {
  key: string;
  label: string;
  count: number;
  pct: number;
}

export interface CitationUsageExample {
  claim: string;
  evidencePointKey: string;
  evidencePointLabel: string;
  sourceTitle: string;
  sourceUrl: string;
  promptText: string;
  categoryLabel: string;
}

export interface CitationEvidencePoint {
  key: string;
  label: string;
  count: number;
  pct: number;
  topDomains: { domain: string; count: number }[];
  sampleClaims: string[];
}

export interface CitationSourceTrait {
  trait: string;
  count: number;
  pct: number;
  whyItGetsCited: string;
  howToReplicate: string;
  sampleClaims: string[];
  topDomains: { domain: string; count: number }[];
}

export interface CitationBucket {
  key: string;
  label: string;
  count: number;
  pct: number;
  // 채널유형 × 소속 교차 — 스택 막대(자사 노출 오버레이)용.
  ownedCount: number;
  competitorCount: number;
  thirdPartyCount: number;
  // 채널유형 × 콘텐츠 주체 교차 — 제목/문맥에 우리·경쟁사 등장(earned 관점). 둘 다 등장 시 양쪽 카운트.
  subjectOursCount: number;
  subjectCompetitorCount: number;
  subjectNoneCount: number;
  // 채널 × 브랜드(넓은 귀속) — 경쟁사 1개 선택 시 그 경쟁사 노출(빨강) 오버레이용.
  brandCounts: Record<string, number>;
  topDomains: { domain: string; count: number }[];
}

export interface CitationUrlRow {
  url: string;
  title: string;
  domain: string;
  count: number;
  pct: number;
  bucketKey: string;
  bucketLabel: string;
  formKey: string;
  formLabel: string;
  topicKey: string;
  topicLabel: string;
  affiliation: SourceAffiliation;
  categoryMix: CitationFacet[];
  evidencePoints: CitationFacet[];
  usageExamples: CitationUsageExample[];
  promptExamples: {
    promptId: string;
    promptText: string;
    categoryLabel: string;
  }[];
}

export interface CitationDomainRow {
  domain: string;
  count: number;
  pct: number;
  responseCount: number;
  uniqueUrls: number;
  // 주체별 건수 — 우리/중립/경쟁사 비중 스택 막대용
  oursCount: number;
  noneCount: number;
  competitorCount: number;
  brandCounts: Record<string, number>; // 경쟁사별 건수(넓은 귀속) — 도메인 순위 경쟁사 필터용
  bucketKey: string;
  bucketLabel: string;
  affiliation: SourceAffiliation;
  categoryMix: CitationFacet[];
  evidencePoints: CitationFacet[];
  usageExamples: CitationUsageExample[];
  topUrls: CitationUrlRow[];
  topForms: CitationFacet[];
  topTopics: CitationFacet[];
  priorityScore: number;
  targetReason: string;
  targetAction: string;
}

export interface CitationPattern {
  key: string;
  label: string;
  count: number;
  pct: number;
  byBucket: Record<string, number>; // 채널유형별 카운트
  topDomains: { domain: string; count: number }[];
  sampleTitles: string[];
  why: string;
  playbook: string;
}

export interface CitationTopic {
  key: string;
  label: string;
  count: number;
  pct: number;
  topDomains: { domain: string; count: number }[];
  sampleTitles: string[];
}

export interface CitationOpportunity {
  domain: string;
  bucketLabel: string;
  affiliation: SourceAffiliation;
  count: number;
  pct: number;
  priority: "최우선" | "높음" | "중간";
  targetReason: string;
  targetAction: string;
  topForms: CitationFacet[];
  topTopics: CitationFacet[];
  exampleTitle: string;
}

export interface CitationActionItem {
  priority: "이번 주" | "다음" | "상시";
  title: string;
  why: string;
  doNow: string[];
  evidence: string[];
  successMetric: string;
}

export interface CitationContentBrief {
  title: string;
  intent: string;
  format: string;
  targetTopic: string;
  sourcePattern: string;
  sections: string[];
  distributeTo: string[];
}

export interface CitationPageFix {
  target: string;
  change: string;
  reason: string;
  checklist: string[];
}

export interface CitationSourceTactic {
  source: string;
  channel: string;
  tactic: string;
  pitch: string;
  evidence: string;
}

export interface CitationConcreteMove {
  priority: "1순위" | "2순위" | "3순위";
  source: string;
  sourceRole: string;
  citedPageTitle: string;
  citedPageUrl: string;
  observedQuestion: string;
  insight: string;
  basisClaims: string[];
  sourceTraits: string[];
  actionType: string;
  assetTitle: string;
  assetAngle: string;
  mustInclude: string[];
  outline: string[];
  publishWhere: string[];
  pageToFix: string;
  successMetric: string;
}

export interface CitationActionPlan {
  headline: string;
  diagnosis: string;
  sourceTraits: CitationSourceTrait[];
  usageExamples: CitationUsageExample[];
  concreteMoves: CitationConcreteMove[];
  nextActions: CitationActionItem[];
  contentBriefs: CitationContentBrief[];
  pageFixes: CitationPageFix[];
  sourceTactics: CitationSourceTactic[];
}

export interface CitationSummary {
  totalCitations: number;
  responsesWithCitation: number;
  totalResponses: number;
  uniqueDomains: number;
  pagesAnalyzed: number; // 본문 스크래핑이 반영된 인용 수 (0 = proxy만)
  ownedCitationCount: number;
  /** 도메인 합계만 남은 회차인데 병원 주소가 공유 호스트 위에 있다. 우리 인용을 가려낼 수 없어 실제보다 적게 보인다. */
  ownedUndercounted?: boolean;
  ownedShare: number;
  competitorCitationCount: number;
  competitorShare: number;
  evidenceContextCount: number;
  evidencePoints: CitationEvidencePoint[];
  sourceTraits: CitationSourceTrait[];
  usageExamples: CitationUsageExample[];
  buckets: CitationBucket[];
  topDomains: CitationDomainRow[];
  topUrls: CitationUrlRow[];
  patterns: CitationPattern[];
  topics: CitationTopic[];
  brandCitations: CitationBrandRow[];
  opportunities: CitationOpportunity[];
  actionPlan: CitationActionPlan;
  /** 가치 축별 인용 전장 — promptAxes(질문→축 맵)가 주입된 호출에서만 채워짐. */
  axisStats?: CitationAxisStat[] | null;
}

/** 가치 축별 인용 전장 — 그 축 질문들의 최종 인용을 주체(자사/경쟁/중립)로 나눈 발생 횟수. */
export interface CitationAxisStat {
  axisId: string;
  /** 주체 분류에 성공한 최종 인용 발생 횟수 — 비율의 분모 */
  n: number;
  ours: number;
  competitor: number;
  neutral: number;
  /** 주체 분류 불가로 제외한 발생 횟수 (수집 실패·비HTML 등) — 투명성 표기용 */
  unclassified: number;
  /** 그 축 인용의 콘텐츠 형태 분포 (축 클릭 → 형태 필터) */
  forms: Array<{ key: string; label: string; count: number }>;
}

// 브랜드별 인용 — "AI가 인용한 출처가 어느 브랜드를 다루나"(넓은 귀속: 제목+문맥+공식도메인, 다중 허용).
export interface CitationBrandRow {
  brand: string;
  count: number;
  isOurs: boolean;
}

export interface BucketRule {
  key: string;
  label: string;
  hosts: string[];
}

export interface BrandProfile {
  brandName: string;
  productCategory: string;
  brandKeywords: string[];
  competitorKeywords: string[];
  ownedHosts: string[];
  ownedUrlPrefixes?: string[];
  // 경쟁사 공식 도메인 정본(competitors.domains) — 소속(affiliation) 판정의 1순위 근거.
  // 한글 경쟁사명은 호스트에 매칭될 수 없어, 도메인 없이는 경쟁사 사이트가 전부
  // third_party 로 새어 나간다 (가상화재 run: 경쟁사 공식 인용 136건 중 104건 누락).
  competitorHosts: string[];
}

export interface CitationContext {
  promptId: string;
  runNumber: number;
  categoryCode: string;
  categoryLabel: string;
  subcategory: string;
  targetCompetitor: string;
  promptText: string;
}

export interface DomainAccumulator {
  domain: string;
  count: number;
  responseKeys: Set<string>;
  urls: Map<string, number>;
  categories: Map<string, number>;
  forms: Map<string, number>;
  topics: Map<string, number>;
  evidencePoints: Map<string, number>;
  usageExamples: CitationUsageExample[];
  bucketKey: string;
  bucketLabel: string;
  affiliation: SourceAffiliation;
  subjOurs: number;
  subjComp: number;
  subjNone: number;
  brands: Map<string, number>; // 이 도메인 인용에서 다뤄진 브랜드별 건수(넓은 귀속)
}

export interface UrlAccumulator {
  url: string;
  title: string;
  domain: string;
  count: number;
  categories: Map<string, number>;
  evidencePoints: Map<string, number>;
  usageExamples: CitationUsageExample[];
  promptExamples: CitationUrlRow["promptExamples"];
  bucketKey: string;
  bucketLabel: string;
  formKey: string;
  formLabel: string;
  topicKey: string;
  topicLabel: string;
  affiliation: SourceAffiliation;
}

export interface PatternAccumulator {
  key: string;
  label: string;
  count: number;
  domains: Map<string, number>;
  titles: Map<string, number>;
  buckets: Map<string, number>; // 채널유형별 카운트 (콘텐츠유형 × 채널 연동용)
}

export interface EvidencePointAccumulator {
  key: string;
  label: string;
  count: number;
  domains: Map<string, number>;
  claims: Map<string, number>;
  examples: CitationUsageExample[];
}

export interface TopicAccumulator {
  key: string;
  label: string;
  count: number;
  domains: Map<string, number>;
  titles: Map<string, number>;
}

// ── 도메인 상세 — 그 도메인의 실제 인용된 페이지 목록 (도메인 순위 행 클릭 → 상세) ──
export type CitationSubject = "ours" | "competitor" | "none";

export interface DomainCitedPage {
  url: string;
  title: string;
  count: number;
  promptCount: number; // 이 URL 을 인용시킨 서로 다른 질문 수
  subject: CitationSubject; // 이 페이지가 누구를 다루나 (우리/경쟁사/중립)
  form: { key: string; label: string }; // 콘텐츠 유형 (스크랩 분류 우선)
  prompts: string[];
}
export interface DomainCitationDetail {
  domain: string;
  totalCitations: number;
  uniqueUrls: number;
  pages: DomainCitedPage[];
}
