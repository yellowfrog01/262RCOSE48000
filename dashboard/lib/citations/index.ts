// 인용 출처 분석 — 공개 API 배럴("@/lib/citations"). 구현은 같은 폴더의 모듈들:
//   types.ts       공개 타입 + 내부 누산기 타입
//   rules.ts       채널(버킷)·콘텐츠 유형·주제·근거 포인트 규칙과 호스트 맵
//   classify.ts    URL/콘텐츠 분류·주제·근거 추론, 집계 보조 함수
//   io.ts          결과 파일·DB 아티팩트 읽기, 요약 캐시
//   profile.ts     브랜드 프로필·소속 판정·브랜드 그룹 귀속
//   action-plan.ts 도메인 조언·우선순위·실행 계획 조립
//   summary.ts     loadCitationSummary (집계 본체)
//   domain.ts      loadDomainCitations (도메인 상세)
//   source-affiliation.ts / source-observations.ts  소속 판정(클라이언트 안전)·단계별 최종 인용
//   page-classifier.ts  인용 페이지 분류기(scrape-citations 전용, Claude Haiku)
export { finalCitationsForRawResponse } from "./source-observations";
export type { AffiliationProfile, SourceAffiliation } from "./source-affiliation";
export type {
  CitationFacet,
  CitationUsageExample,
  CitationEvidencePoint,
  CitationSourceTrait,
  CitationBucket,
  CitationUrlRow,
  CitationDomainRow,
  CitationPattern,
  CitationTopic,
  CitationOpportunity,
  CitationActionItem,
  CitationContentBrief,
  CitationPageFix,
  CitationSourceTactic,
  CitationConcreteMove,
  CitationActionPlan,
  CitationSummary,
  CitationAxisStat,
  CitationBrandRow,
  CitationSubject,
  DomainCitedPage,
  DomainCitationDetail,
} from "./types";
export {
  canonicalCitationUrl,
  classifyCitationContentType,
  inferContentForm,
} from "./classify";
export { loadPageSubjects, loadAffiliationProfile } from "./profile";
export { loadCitationSummary } from "./summary";
export { loadDomainCitations } from "./domain";
