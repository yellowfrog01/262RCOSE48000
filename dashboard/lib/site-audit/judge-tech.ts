// tech_audit/judge.py(tech-verdict-v2)·blog_audit/judge.py(blog-verdict-v2)의
// 결정론적 판정 로직을 동일 임계값으로 포팅한 모듈. 수집 JSON은 관측 사실만 담고
// 판정·점수는 여기서 파생하므로, 임계값을 바꿀 때는 파이썬 judge와 함께 바꿔야 한다.
// 스키마·타입·라벨은 ./contracts.ts (순수 계약).

import { z } from "zod";
import { TECH_CATEGORY_LABELS, TECH_CHECK_TITLES, TECH_VERDICT_VERSION, TechCheckSchema, type AuditIssue, type CategoryScore, type Priority, type TechAuditData, type TechAuditReport, type TechPageSummary, type TechVerdict, type VerdictLevel } from "./contracts";
import { buildExecutionMetadata, compact, countLevels, normalizeCoverageMode, normalizeTypeCoverage, numberOf, objectOf, obsOf, scoreFromCounts, truthy, type Obs } from "./judge-common";

// ---------------------------------------------------------------------------
// Tech Audit 판정

export const TECH_P0_CHECKS = new Set([
  "https_enabled",
  "http_to_https_redirect",
  "robots_blocks_all",
  "ai_search_crawler_access",
  "response_status",
  "noindex_meta",
  "mixed_content",
  "ai_crawler_purpose_policy",
  "visible_text_volume",
]);

/**
 * AI 검색엔진(ChatGPT/Perplexity/Claude 등)이 이 사이트를 (1) 발견해 접근하고
 * (2) 내용을 정확히 해석·인용할 수 있는지에 직접 영향을 주는 체크만 추린 집합.
 * HSTS/CSP/쿠키 보안 속성 같은 일반 웹 보안 항목은 여기 포함하지 않는다 —
 * 브라우저 보안이지 AI 크롤러의 발견·인용 가능 여부와는 무관하기 때문이다.
 */
export const GEO_CHECK_IDS = new Set([
  "ai_search_crawler_access",
  "ai_crawler_purpose_policy",
  "llms_txt_present",
  "robots_present",
  "robots_blocks_all",
  "robots_lists_sitemap",
  "sitemap_present",
  "sitemap_valid_xml",
  "sitemap_index_resolves",
  "sitemap_detail_coverage",
  "sitemap_size_limit",
  "soft_404",
  "visible_text_volume",
  "noindex_meta",
  "response_status",
  "jsonld_present",
  "jsonld_valid",
  "jsonld_types",
  "jsonld_org_identity",
  "canonical_present",
  "title_present",
  "meta_description_present",
  "og_tags",
]);

/** warning이어도 GEO 레버리지가 커서 P2(개선 권장)에 묻히면 안 되는 체크 */
export const TECH_GEO_WARNING_P1 = new Set([
  "llms_txt_present",
  "ai_search_crawler_access",
  "jsonld_present",
  "jsonld_types",
  "robots_lists_sitemap",
  "ai_crawler_purpose_policy",
  "sitemap_detail_coverage",
  "jsonld_org_identity",
]);

export type TechCheck = z.infer<typeof TechCheckSchema>;

/** 관측 사실을 짧은 한국어 근거로 요약 — 규칙이 없으면 compact JSON 폴백. */
export function describeTechObserved(id: string, obs: Obs, status: string): string {
  switch (id) {
    case "https_enabled":
      return truthy(obs, "https") ? "HTTPS 정상 응답" : `HTTPS 아님 (status=${obs.status_code ?? "?"})`;
    case "http_to_https_redirect":
      return truthy(obs, "redirects_to_https") ? "리다이렉트 확인" : "리다이렉트 없음";
    case "hsts": {
      if (!truthy(obs, "present")) return "미제공";
      const maxAge = numberOf(obs.max_age);
      const reasons: string[] = [];
      if ((maxAge ?? 0) < 31536000) reasons.push("유효기간 1년 미만");
      if (!truthy(obs, "include_subdomains")) reasons.push("하위도메인 미포함");
      return reasons.length ? `적용됨 · ${reasons.join(", ")}` : "적용됨 (1년 이상, 하위도메인 포함)";
    }
    case "csp":
      if (!truthy(obs, "present")) return "미제공";
      return truthy(obs, "has_unsafe_inline") ? "적용됨 · unsafe-inline 포함(취약)" : "적용됨 · 안전";
    case "cookie_flags": {
      if (!truthy(obs, "has_set_cookie")) return "Set-Cookie 없음";
      const flags = ["secure", "httponly", "samesite"].filter((k) => truthy(obs, k));
      return flags.length ? `적용: ${flags.join(", ")}` : "보안 속성 미적용";
    }
    case "server_header_leak": {
      const leaks = Array.isArray(obs.version_leaks) ? obs.version_leaks : [];
      return leaks.length ? `버전 노출: ${compact(leaks, 100)}` : "버전 노출 없음";
    }
    case "sitemap_present": {
      const count = numberOf(obs.url_count);
      return truthy(obs, "present")
        ? `제공됨${count !== null ? ` (URL ${count}개)` : ""}`
        : "미제공";
    }
    case "response_status":
      return `status=${obs.status_code ?? "?"}`;
    case "title_present": {
      const len = numberOf(obs.length);
      return truthy(obs, "present") ? `길이 ${len ?? "?"}자` : "없음";
    }
    case "meta_description_present": {
      const len = numberOf(obs.length);
      return truthy(obs, "present") ? `길이 ${len ?? "?"}자` : "없음";
    }
    case "canonical_present":
      if (!truthy(obs, "present")) return "없음";
      return obs.self_referential === false ? "자기참조 아님" : "자기참조 canonical";
    case "h1_count":
      return `H1 ${numberOf(obs.count) ?? 0}개`;
    case "og_tags":
      if (!truthy(obs, "present")) return "없음";
      return `og:title ${truthy(obs, "has_title") ? "있음" : "없음"}, og:image ${truthy(obs, "has_image") ? "있음" : "없음"}`;
    case "jsonld_present":
      return truthy(obs, "present")
        ? `블록 ${numberOf(obs.block_count) ?? "?"}개`
        : "없음";
    case "jsonld_valid": {
      const errors = Array.isArray(obs.parse_errors) ? obs.parse_errors : [];
      return errors.length ? `구문 오류 ${errors.length}건` : "유효";
    }
    case "jsonld_types": {
      const types = Array.isArray(obs.types) ? obs.types : [];
      return types.length ? `types: ${compact(types, 120)}` : "타입 없음";
    }
    case "images_alt_coverage": {
      const pct = numberOf(obs.coverage_pct);
      const total = numberOf(obs.total);
      if (pct === null) return "이미지 없음";
      return `${pct}% (${numberOf(obs.with_alt) ?? "?"}/${total ?? "?"})`;
    }
    case "mixed_content": {
      const count = numberOf(obs.insecure_count) ?? 0;
      return count ? `HTTP 리소스 ${count}개` : "없음";
    }
    case "noindex_meta":
      return truthy(obs, "noindex") ? "noindex 설정됨" : "없음";
    case "ai_search_crawler_access": {
      const blocked = Array.isArray(obs.blocked_all_agents)
        ? obs.blocked_all_agents
        : [];
      const partial = Array.isArray(obs.partial_restriction_agents)
        ? obs.partial_restriction_agents
        : [];
      if (!blocked.length && !partial.length) return "AI 검색 크롤러 전면 차단 없음";
      return `전면 차단 ${compact(blocked, 100)}, 부분 제한 ${compact(partial, 100)}`;
    }
    case "ai_crawler_purpose_policy": {
      const purposes = (obs.purposes ?? {}) as Record<
        string,
        { all_blocked?: boolean; blocked_all_agents?: unknown[]; partial_restriction_agents?: unknown[] }
      >;
      const labels: Record<string, string> = {
        training: "학습",
        search_index: "검색 색인",
        realtime_fetch: "실시간 fetch",
      };
      const parts = Object.entries(purposes).map(([key, p]) => {
        const blocked = Array.isArray(p?.blocked_all_agents) ? p.blocked_all_agents.length : 0;
        const partial = Array.isArray(p?.partial_restriction_agents)
          ? p.partial_restriction_agents.length
          : 0;
        const state = p?.all_blocked ? "전면 차단" : blocked || partial ? "일부 제한" : "허용";
        return `${labels[key] ?? key}: ${state}`;
      });
      return parts.length ? parts.join(" · ") : "관측 없음";
    }
    case "soft_404": {
      const code = numberOf(obs.status_code);
      if (truthy(obs, "returns_not_found")) return `없는 경로가 정상적으로 ${code}를 반환`;
      return `없는 경로가 ${code ?? "?"} 응답${truthy(obs, "redirected") ? " (리다이렉트됨)" : ""}`;
    }
    case "visible_text_volume": {
      if (truthy(obs, "skipped_non_html")) return "HTML 아님 — 측정 제외";
      const chars = numberOf(obs.chars) ?? 0;
      return `JS 없이 보이는 본문 ${chars}자`;
    }
    case "sitemap_detail_coverage": {
      if (!truthy(obs, "sitemap_present")) return "sitemap 없음";
      const inMap = numberOf(obs.sitemap_pdp_count) ?? 0;
      const linked = numberOf(obs.homepage_linked_pdp_count) ?? 0;
      return `sitemap 내 상세(PDP) ${inMap}개 · 홈에서 링크된 상세 ${linked}개`;
    }
    case "sitemap_size_limit": {
      const max = numberOf(obs.max_urls_in_single_document) ?? 0;
      return truthy(obs, "approaching_limit")
        ? `단일 문서 ${max}개 URL — 5만 한도 접근`
        : `단일 문서 최대 ${max}개 URL`;
    }
    case "jsonld_org_identity": {
      const pages = numberOf(obs.pages_with_organization) ?? 0;
      const ids = Array.isArray(obs.distinct_ids) ? obs.distinct_ids : [];
      const missing = numberOf(obs.pages_missing_id_count) ?? 0;
      if (!pages) return "Organization 선언 없음";
      return `Organization 선언 ${pages}페이지 · 고유 @id ${ids.length}개 · @id 누락 ${missing}페이지`;
    }
    default: {
      if (typeof obs.present === "boolean") {
        return obs.present ? "제공됨" : "미제공";
      }
      if (Object.keys(obs).length === 0) {
        return status === "not_present" ? "관측되지 않음" : "-";
      }
      return compact(obs, 140);
    }
  }
}

export function evaluateTechCheck(check: TechCheck, pageType = ""): TechVerdict {
  const id = check.id || "unknown";
  const category = check.category || "other";
  const obs = obsOf(check);
  const status = (check.status || "").toLowerCase();
  const url = check.target_url || "";
  const evidence = describeTechObserved(id, obs, status);

  // 수집된 구문 오류는 사이트 문제 — 측정실패로 분류하지 않는다.
  const observedSyntaxFailure =
    (id === "sitemap_valid_xml" && obs.valid_xml === false) ||
    (id === "jsonld_valid" && Array.isArray(obs.parse_errors) && obs.parse_errors.length > 0);
  if ((status === "error" || status === "skipped_robots") && !observedSyntaxFailure) {
    return {
      id,
      category,
      level: "error",
      evidence,
      action: "수집 오류를 확인한 뒤 다시 측정",
      url,
    };
  }

  let level: VerdictLevel = "ok";
  let action = "";
  const present = truthy(obs, "present");

  switch (id) {
    case "https_enabled":
      level = truthy(obs, "https") && obs.status_code === 200 ? "ok" : "problem";
      action = "HTTPS 정상 응답을 구성";
      break;
    case "http_to_https_redirect":
      level = truthy(obs, "redirects_to_https") ? "ok" : "problem";
      action = "HTTP 요청을 HTTPS로 영구 리다이렉트";
      break;
    case "hsts": {
      const maxAge = numberOf(obs.max_age) ?? 0;
      level =
        present && maxAge >= 31536000 && truthy(obs, "include_subdomains")
          ? "ok"
          : present
            ? "warning"
            : "problem";
      action = "HSTS max-age를 1년 이상으로 설정하고 includeSubDomains 검토";
      break;
    }
    case "csp":
      level = present && !truthy(obs, "has_unsafe_inline") ? "ok" : present ? "warning" : "problem";
      action = "Content-Security-Policy를 적용하고 unsafe-inline 축소";
      break;
    case "x_frame_options":
    case "x_content_type_options":
      level = present ? "ok" : "problem";
      action = "보안 응답 헤더 추가";
      break;
    case "referrer_policy":
    case "permissions_policy":
      level = present ? "ok" : "warning";
      action = "권장 보안 응답 헤더 추가";
      break;
    case "server_header_leak":
      level = Array.isArray(obs.version_leaks) && obs.version_leaks.length ? "warning" : "ok";
      action = "Server/X-Powered-By 버전 정보 제거";
      break;
    case "cookie_flags": {
      if (!truthy(obs, "has_set_cookie")) {
        level = "na";
      } else {
        const flags = ["secure", "httponly", "samesite"].filter((k) => truthy(obs, k)).length;
        level = flags === 3 ? "ok" : flags === 0 ? "problem" : "warning";
        action = "쿠키에 Secure, HttpOnly, SameSite 속성 적용";
      }
      break;
    }
    case "robots_present":
      level = present ? "ok" : "warning";
      action = "robots.txt를 명시적으로 제공";
      break;
    case "robots_blocks_all":
      level = truthy(obs, "blocks_all") ? "problem" : "ok";
      action = "의도하지 않은 전체 크롤 차단 해제";
      break;
    case "robots_lists_sitemap":
      level = truthy(obs, "lists_sitemap") ? "ok" : "warning";
      action = "robots.txt에 sitemap 위치 추가";
      break;
    case "ai_search_crawler_access": {
      const agents = Array.isArray(obs.agents) ? obs.agents : [];
      const blocked = Array.isArray(obs.blocked_all_agents)
        ? obs.blocked_all_agents
        : [];
      const partial = Array.isArray(obs.partial_restriction_agents)
        ? obs.partial_restriction_agents
        : [];
      level =
        agents.length > 0 && blocked.length >= agents.length
          ? "problem"
          : blocked.length > 0 || partial.length > 0
            ? "warning"
            : "ok";
      action = "AI 검색 crawler별 robots 규칙을 검토하고 핵심 콘텐츠 접근 허용";
      break;
    }
    case "sitemap_present":
      level = present ? "ok" : "problem";
      action = "유효한 sitemap.xml 제공";
      break;
    case "sitemap_valid_xml":
      level = truthy(obs, "valid_xml") ? "ok" : status === "not_present" ? "na" : "problem";
      action = "sitemap XML 형식 수정";
      break;
    case "sitemap_index_resolves":
      level = !truthy(obs, "is_index")
        ? "na"
        : (numberOf(obs.confirmed_failure_count) ?? 0) > 0
          ? "problem"
          : obs.resolution_status === "observed" &&
              (numberOf(obs.child_urls_found) ?? 0) > 0
          ? "ok"
          : "problem";
      action = "sitemap index의 하위 sitemap 접근성 수정";
      break;
    case "llms_txt_present":
    case "favicon_present":
      level = present ? "ok" : "warning";
      action = "AI/브랜드 발견성 보조 파일 제공";
      break;
    case "response_status": {
      const code = numberOf(obs.status_code) ?? 0;
      level = code >= 200 && code < 400 ? "ok" : "problem";
      action = "페이지 HTTP 응답 오류 수정";
      break;
    }
    case "title_present": {
      const length = numberOf(obs.length) ?? 0;
      level = !present ? "problem" : length >= 10 && length <= 60 ? "ok" : "warning";
      action = "고유 title을 10~60자로 작성";
      break;
    }
    case "meta_description_present": {
      const length = numberOf(obs.length) ?? 0;
      level = !present ? "problem" : length >= 50 && length <= 160 ? "ok" : "warning";
      action = "고유 meta description을 50~160자로 작성";
      break;
    }
    case "canonical_present":
      level = !present || obs.self_referential === false ? "warning" : "ok";
      action = "의도에 맞는 canonical URL 지정";
      break;
    case "h1_count":
      level = (numberOf(obs.count) ?? 0) === 1 ? "ok" : "warning";
      action = "페이지의 대표 H1을 하나로 정리";
      break;
    case "og_tags":
      level =
        truthy(obs, "has_title") && truthy(obs, "has_image")
          ? "ok"
          : present
            ? "warning"
            : "problem";
      action = "og:title과 og:image를 포함한 Open Graph 메타 추가";
      break;
    case "jsonld_present":
      level = present ? "ok" : pageType === "pdp" ? "problem" : "warning";
      action = "페이지 유형에 맞는 JSON-LD 추가";
      break;
    case "jsonld_valid": {
      const errors = Array.isArray(obs.parse_errors) ? obs.parse_errors : [];
      level = errors.length ? "problem" : status === "not_present" ? "na" : "ok";
      action = "JSON-LD 구문 오류 수정";
      break;
    }
    case "jsonld_types":
      if (pageType === "pdp") {
        level = truthy(obs, "has_product") ? "ok" : "problem";
        action = "PDP에 Product 구조화데이터 추가";
      } else {
        level = Array.isArray(obs.types) && obs.types.length ? "ok" : "na";
      }
      break;
    case "hreflang_present":
      level = !present ? "na" : truthy(obs, "has_x_default") ? "ok" : "warning";
      action = "다국어 페이지에 x-default hreflang 추가";
      break;
    case "viewport_meta":
    case "charset_declared":
    case "html_lang":
      level = present ? "ok" : "warning";
      action = "기본 문서 메타데이터 추가";
      break;
    case "images_alt_coverage": {
      const coverage = numberOf(obs.coverage_pct);
      if (coverage === null) {
        level = "na";
      } else {
        level = coverage >= 90 ? "ok" : coverage >= 50 ? "warning" : "problem";
        action = "정보성 이미지의 alt 텍스트 보강";
      }
      break;
    }
    case "mixed_content":
      level = (numberOf(obs.insecure_count) ?? 0) === 0 ? "ok" : "problem";
      action = "HTTPS 페이지의 HTTP 리소스 제거";
      break;
    case "noindex_meta":
      level = truthy(obs, "noindex") ? "problem" : "ok";
      action = "의도하지 않은 noindex 제거";
      break;
    case "ai_crawler_purpose_policy": {
      const purposes = (obs.purposes ?? {}) as Record<
        string,
        { all_blocked?: boolean; blocked_all_agents?: unknown[]; partial_restriction_agents?: unknown[] }
      >;
      const search = purposes.search_index ?? {};
      const fetch = purposes.realtime_fetch ?? {};
      const training = purposes.training ?? {};
      const restricted = (p: typeof search) =>
        (Array.isArray(p.blocked_all_agents) && p.blocked_all_agents.length > 0) ||
        (Array.isArray(p.partial_restriction_agents) && p.partial_restriction_agents.length > 0);
      if (search.all_blocked || fetch.all_blocked) {
        level = "problem";
        action = "검색 색인·실시간 fetch용 AI 크롤러 차단 해제 (인용 유입 자체가 죽는다)";
      } else if (restricted(search) || restricted(fetch)) {
        level = "warning";
        action = "검색 색인·fetch용 AI 크롤러의 부분 제한 규칙 검토";
      } else if (training.all_blocked) {
        level = "warning";
        action = "학습용 크롤러 전면 차단은 미래 모델의 브랜드 인지(LLMO) 손실 — 의도한 전략인지 확인";
      } else {
        level = "ok";
      }
      break;
    }
    case "soft_404": {
      const code = numberOf(obs.status_code) ?? 0;
      if (truthy(obs, "returns_not_found")) {
        level = "ok";
      } else if (code === 200) {
        level = "problem";
        action = "없는 경로에 200 응답(soft-404) 수정 — 색인 예산 낭비와 오류 페이지 색인 유발";
      } else {
        level = "warning";
        action = "없는 경로의 응답 코드를 404/410으로 정리";
      }
      break;
    }
    case "visible_text_volume": {
      const chars = numberOf(obs.chars) ?? 0;
      if (truthy(obs, "skipped_non_html")) {
        level = "na";
      } else if (chars < 150) {
        level = "problem";
        action = "JS 없이 받은 HTML에 본문이 거의 없음(CSR 의심) — SSR/SSG/프리렌더 적용";
      } else if (chars < 400) {
        level = "warning";
        action = "크롤러가 읽는 본문 텍스트가 적음 — SSR 노출 범위 확대 검토";
      } else {
        level = "ok";
      }
      break;
    }
    case "sitemap_detail_coverage": {
      if (!truthy(obs, "sitemap_present")) {
        level = "na";
      } else if (
        (numberOf(obs.homepage_linked_pdp_count) ?? 0) > 0 &&
        (numberOf(obs.sitemap_pdp_count) ?? 0) === 0 &&
        !truthy(obs, "sitemap_discovery_truncated")
      ) {
        level = "warning";
        action = "홈에서 링크되는 상세(PDP) 페이지가 sitemap에 없음 — 상세 페이지 전체를 sitemap에 포함";
      } else {
        level = "ok";
      }
      break;
    }
    case "sitemap_size_limit": {
      if (!truthy(obs, "present")) {
        level = "na";
      } else if (truthy(obs, "approaching_limit")) {
        level = "warning";
        action = "단일 sitemap 문서가 5만 URL 한도에 접근 — sitemap index로 샤딩";
      } else {
        level = "ok";
      }
      break;
    }
    case "jsonld_org_identity": {
      const pages = numberOf(obs.pages_with_organization) ?? 0;
      const ids = Array.isArray(obs.distinct_ids) ? obs.distinct_ids : [];
      const missing = numberOf(obs.pages_missing_id_count) ?? 0;
      if (pages < 2) {
        level = status === "not_present" ? "na" : "ok";
      } else if (ids.length > 1 || (ids.length === 0 && missing >= 2)) {
        level = "warning";
        action = "Organization @id를 사이트 전역 단일 값으로 통일 (페이지별 재선언은 엔티티 분열)";
      } else {
        level = "ok";
      }
      break;
    }
    default:
      if (status === "not_present") level = "warning";
      break;
  }

  const actionable = level === "warning" || level === "problem";
  if (actionable && !action) action = "관련 메타데이터와 설정 보강";
  return { id, category, level, evidence, action: actionable ? action : "", url };
}

export function techPriority(id: string, level: VerdictLevel): Priority {
  if (level === "problem" && TECH_P0_CHECKS.has(id)) return "P0";
  if (level === "problem") return "P1";
  if (level === "warning" && TECH_GEO_WARNING_P1.has(id)) return "P1";
  return "P2";
}

export function techCheckTitle(id: string): string {
  return TECH_CHECK_TITLES[id] ?? id;
}

/** AI 검색엔진의 접근 자체를 막는 체크 — 있으면 다른 무엇보다 먼저 알려야 한다 */
export const GEO_BLOCKING_IDS = new Set([
  "ai_search_crawler_access",
  "ai_crawler_purpose_policy",
  "robots_blocks_all",
  "noindex_meta",
  "visible_text_volume",
]);

/** 비개발자가 스코어·표를 안 봐도 상태를 알 수 있는 한 줄 요약 */
export function buildTechHeadline(geoScore: number | null, issues: AuditIssue[]): string {
  const blocking = issues.some(
    (issue) => issue.level === "problem" && GEO_BLOCKING_IDS.has(issue.id),
  );
  if (blocking) {
    return "AI 검색엔진이 사이트 콘텐츠에 접근하지 못하고 있습니다 — 가장 먼저 해결해야 합니다.";
  }
  if (geoScore === null) {
    return "AI 검색 가시성을 판단할 데이터가 아직 부족합니다.";
  }
  if (geoScore >= 85) {
    return "AI 검색엔진이 사이트를 발견하고 인용하는 데 큰 문제가 없습니다.";
  }
  if (geoScore >= 60) {
    return "AI 검색엔진이 사이트를 찾을 수는 있지만, 몇 가지만 개선하면 인용 가능성이 더 높아집니다.";
  }
  return "AI 검색엔진이 이 사이트를 발견·인용하기 어려운 상태입니다 — 아래 우선순위 항목부터 처리하세요.";
}

export const PRIORITY_ORDER: Record<Priority, number> = { P0: 0, P1: 1, P2: 2 };

/** warning/problem 판정을 (check_id, level) 단위로 묶어 개선 항목 목록을 만든다. */
export function groupIssues(
  rows: Array<{
    id: string;
    title: string;
    level: VerdictLevel;
    priority: Priority;
    action: string;
    evidence: string;
    target: string;
  }>,
): AuditIssue[] {
  const grouped = new Map<string, AuditIssue>();
  for (const row of rows) {
    if (row.level !== "warning" && row.level !== "problem") continue;
    const key = `${row.id}:${row.level}`;
    const existing = grouped.get(key);
    if (existing) {
      if (row.target && !existing.targets.includes(row.target)) {
        existing.targets.push(row.target);
      }
    } else {
      grouped.set(key, {
        id: row.id,
        title: row.title,
        level: row.level,
        priority: row.priority,
        action: row.action,
        evidence: row.evidence,
        targets: row.target ? [row.target] : [],
        geoImpact: GEO_CHECK_IDS.has(row.id),
      });
    }
  }
  return Array.from(grouped.values()).sort((a, b) => {
    if (a.priority !== b.priority) return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (a.level !== b.level) return a.level === "problem" ? -1 : 1;
    // Stable ASCII identifiers are part of the audit contract. Sorting by the
    // translated title would make report order depend on the host ICU/locale.
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

export function evaluateTechAudit(data: TechAuditData): TechAuditReport {
  const hostVerdicts = (data.host_checks ?? []).map((check) => evaluateTechCheck(check));

  const pageVerdicts: Array<TechVerdict & { pageUrl: string; pageType: string }> = [];
  const pages: TechPageSummary[] = (data.sampled_pages ?? []).map((page) => {
    const verdicts = (page.checks ?? []).map((check) => {
      const v = evaluateTechCheck(check, page.page_type ?? "");
      pageVerdicts.push({ ...v, pageUrl: page.url, pageType: page.page_type ?? "" });
      return v;
    });
    return {
      url: page.url,
      pageType: page.page_type ?? "",
      statusCode: page.status_code ?? null,
      counts: countLevels(verdicts.map((v) => v.level)),
      findings: verdicts.map((v) => ({
        id: v.id,
        title: techCheckTitle(v.id),
        level: v.level,
        evidence: v.evidence,
      })),
    };
  });

  const allVerdicts = [...hostVerdicts, ...pageVerdicts];
  const counts = countLevels(allVerdicts.map((v) => v.level));

  const categoryOrder = ["security", "crawlability", "page"];
  const byCategory = new Map<string, VerdictLevel[]>();
  for (const v of allVerdicts) {
    const key = categoryOrder.includes(v.category) ? v.category : "other";
    byCategory.set(key, [...(byCategory.get(key) ?? []), v.level]);
  }
  const categories: CategoryScore[] = [...categoryOrder, "other"]
    .filter((key) => byCategory.has(key))
    .map((key) => {
      const levels = byCategory.get(key)!;
      const catCounts = countLevels(levels);
      return {
        key,
        label: TECH_CATEGORY_LABELS[key] ?? key,
        score: scoreFromCounts(catCounts),
        counts: catCounts,
      };
    });

  const issues = groupIssues([
    ...hostVerdicts.map((v) => ({
      id: v.id,
      title: techCheckTitle(v.id),
      level: v.level,
      priority: techPriority(v.id, v.level),
      action: v.action,
      evidence: v.evidence,
      target: "",
    })),
    ...pageVerdicts.map((v) => ({
      id: v.id,
      title: techCheckTitle(v.id),
      level: v.level,
      priority: techPriority(v.id, v.level),
      action: v.action,
      evidence: v.evidence,
      target: v.pageUrl,
    })),
  ]);

  const measurementFailures = allVerdicts
    .filter((v) => v.level === "error")
    .map((v) => ({
      id: v.id,
      title: techCheckTitle(v.id),
      level: v.level,
      evidence: v.url ? `${v.evidence} (${v.url})` : v.evidence,
    }));

  const geoCounts = countLevels(
    allVerdicts.filter((v) => GEO_CHECK_IDS.has(v.id)).map((v) => v.level),
  );
  const geoScore = scoreFromCounts(geoCounts);
  const headline = buildTechHeadline(geoScore, issues);

  const blogTargets = data.blog_discovery?.found ? data.blog_discovery?.blog_targets ?? [] : [];
  const rawCoverage = objectOf(data.sample_coverage);
  const sitemapObservedCount = numberOf(
    obsOf((data.host_checks ?? []).find((check) => check.id === "sitemap_present") ?? {}).url_count,
  );
  const discoveredUrlCount =
    numberOf(rawCoverage.discovered_url_count) ??
    numberOf(rawCoverage.discovered_count) ??
    numberOf(data.sitemap_url_count) ??
    sitemapObservedCount;
  const sampledPageCount =
    numberOf(rawCoverage.sampled_page_count) ??
    numberOf(rawCoverage.sampled_count) ??
    pages.length;
  const rawTruncated = rawCoverage.truncated;

  return {
    schemaVersion: data.schema_version ?? "legacy-unversioned",
    verdictVersion: TECH_VERDICT_VERSION,
    execution: buildExecutionMetadata({
      runId: data.run_id,
      asOf: data.as_of,
      generatedAt: data.generated_at,
      protocolVersion: data.protocol_version,
      provenance: data.provenance,
      fallbackMode: "static_http",
    }),
    coverage: {
      mode: normalizeCoverageMode(rawCoverage.mode),
      discoveredUrlCount,
      eligibleUrlCount:
        numberOf(rawCoverage.eligible_url_count) ??
        numberOf(rawCoverage.eligible_count),
      sampledPageCount: Math.max(0, Math.trunc(sampledPageCount)),
      excludedByRobotsCount:
        numberOf(rawCoverage.excluded_by_robots_count) ??
        numberOf(rawCoverage.excluded_robots_count),
      truncated:
        typeof rawTruncated === "boolean"
          ? rawTruncated
          : false,
      sitemapDiscoveryTruncated:
        typeof rawCoverage.sitemap_discovery_truncated === "boolean"
          ? rawCoverage.sitemap_discovery_truncated
          : Boolean(data.sitemap_collection?.truncated),
      sitemapDiscoveryMaxUrls:
        numberOf(rawCoverage.sitemap_discovery_max_urls) ??
        numberOf(data.sitemap_collection?.limits?.max_urls),
      countsByType: normalizeTypeCoverage(rawCoverage, pages),
    },
    generatedAt: data.generated_at ?? "",
    siteUrl: data.inputs?.site_url ?? "",
    platform: data.inputs?.platform ?? "unknown",
    score: scoreFromCounts(counts),
    counts,
    categories,
    issues,
    measurementFailures,
    hostFindings: hostVerdicts.map((v) => ({
      id: v.id,
      title: techCheckTitle(v.id),
      category: TECH_CATEGORY_LABELS[v.category] ?? v.category,
      level: v.level,
      evidence: v.evidence,
    })),
    pages,
    blogDetected: blogTargets[0]?.url ?? null,
    geo: { score: geoScore, counts: geoCounts },
    headline,
  };
}
