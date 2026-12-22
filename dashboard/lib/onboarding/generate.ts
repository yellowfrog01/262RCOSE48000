import { normDomain } from "../brands/settings";
import { isSharedHost, ownedPrefixFromUrl } from "../brands/shared-hosts";
import { EMPTY_FACTBOOK_PAYLOAD, type FactbookPayload } from "../brands/factbook-contracts";
import type {
  CustomerAnswers,
  MeasurementDesign,
  OnboardingView,
  ResearchPayload,
} from "./contracts";

/**
 * 생성 단계 빌더 — research + customer_answers + measurement_design 을
 * 팩트북 초안과 brand_config.json 으로 변환한다. 결정적 코드(LLM 아님).
 * onboard-generate.ts CLI 가 사용한다.
 */

const CLINIC_PROMPT_POOL = 60;

/** 항목별 최종값 — 고객 답변(corrected/answered)이 웹 조사를 이긴다. */
export function resolveFinalItems(
  research: ResearchPayload | null,
  answers: CustomerAnswers | null,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const item of research?.items ?? []) {
    if (item.status === "confirmed" && item.value.length) out.set(item.key, item.value);
  }
  for (const answer of answers?.items ?? []) {
    if (answer.resolution === "confirmed") continue; // 조사값 유지
    if (answer.value.length) out.set(answer.key, answer.value);
    else if (answer.resolution === "corrected") out.delete(answer.key); // 정정인데 빈값 = 조사값 부정
  }
  return out;
}

const URL_IN_TEXT = /https?:\/\/[^\s)"'<>]+/i;
const BARE_DOMAIN = /(?<![@\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s)"'<>]*)?/i;
const BLOG_HOST = /(?:^|\.)(?:blog\.naver\.com|blog\.me|tistory\.com|brunch\.co\.kr)$/;

function urlInLine(line: string): string | null {
  const full = line.match(URL_IN_TEXT);
  if (full) return full[0];
  const bare = line.match(BARE_DOMAIN);
  return bare ? `https://${bare[0]}` : null;
}

/**
 * 병원 사이트 주소. url 항목은 "예약 페이지: https://…" 처럼 설명이 붙어 올 수 있어 주소만 뽑는다.
 * url 이 없으면 blog 항목, 그다음 채널 목록 속 블로그 주소를 쓴다.
 */
export function resolveSiteUrls(finals: Map<string, string[]>): string[] {
  const pick = (key: string) =>
    (finals.get(key) ?? []).map(urlInLine).filter((url): url is string => Boolean(url));
  const direct = [...pick("url"), ...pick("blog")];
  if (direct.length) return Array.from(new Set(direct));
  return pick("channels").filter((url) => BLOG_HOST.test(normDomain(url) ?? ""));
}

/** 팩트북 초안 — confirmed 는 비워 두어 기존 고객 확인 흐름이 받게 한다. */
export function buildFactbookPayload(state: OnboardingView): FactbookPayload {
  const finals = resolveFinalItems(state.research, state.customer_answers);
  const answers = state.customer_answers;
  const clip = (values: string[] | undefined): string[] =>
    (values ?? []).map((value) => value.slice(0, 500)).slice(0, 50);

  const naming = [state.display_name, ...clip(finals.get("url"))];
  const products = clip([
    ...(finals.get("products") ?? []),
    ...(finals.get("sku_pricing") ?? []),
    ...(finals.get("address") ?? []),
    ...(finals.get("coverage_area") ?? []),
  ]);
  const certifications = clip([
    ...(finals.get("certifications") ?? []),
    ...(finals.get("credentials") ?? []),
    ...(finals.get("owner_credentials") ?? []),
    ...(finals.get("press") ?? []),
  ]);
  const claims = clip([
    ...(answers?.differentiators_confirmed ?? []),
    ...(answers?.strengths_text ? [answers.strengths_text.slice(0, 500)] : []),
  ]);
  const notes = clip([
    ...(finals.get("channels") ?? []),
    ...(finals.get("platform") ?? []),
  ]);
  return {
    ...EMPTY_FACTBOOK_PAYLOAD,
    naming: naming.filter(Boolean).slice(0, 50),
    products,
    certifications,
    claims,
    restrictions: [], // 규제 표현 가드는 업종 검토 후 운영자가 채운다
    notes,
  };
}

/** brand_config.json — 파이프라인(02)이 읽는 실행 캐시의 초기본. */
export function buildBrandConfig(state: OnboardingView): Record<string, unknown> {
  const design: MeasurementDesign | null = state.measurement_design;
  const finals = resolveFinalItems(state.research, state.customer_answers);
  const urls = resolveSiteUrls(finals);
  const domains = Array.from(
    new Set(
      urls
        .map((url) => normDomain(url))
        .filter((domain): domain is string => Boolean(domain) && !isSharedHost(domain as string)),
    ),
  );
  const ownedUrlPrefixes = Array.from(
    new Set(urls.map(ownedPrefixFromUrl).filter((prefix): prefix is string => Boolean(prefix))),
  );
  const personas = (finals.get("personas") ?? []).map((desc, i) => ({
    id: `P${i + 1}`,
    desc,
  }));

  const config: Record<string, unknown> = {
    brand_slug: state.brand_slug,
    brand_name: state.display_name,
    brand_keywords: design?.brand_keywords?.length
      ? design.brand_keywords
      : [state.display_name],
    product_category: design?.category || "",
    product_description: [
      ...(finals.get("products") ?? []),
      ...(state.customer_answers?.strengths_text
        ? [state.customer_answers.strengths_text]
        : []),
    ]
      .join(" / ")
      .slice(0, 2000),
    competitors: design?.competitors ?? [],
    site: { url: urls[0] ?? "" },
    prompt_domain: "clinic",
    audit_settings: {
      // 02 후보 수. select_clinic_prompts 가 여기서 30개를 고른다.
      total_prompts: CLINIC_PROMPT_POOL,
      // 03 이 읽는 키는 전부 audit_settings 아래다. repeat_count 는 category_repeat_count 의 상한이라 같이 둔다.
      repeat_count: 2,
      category_repeat_count: { "*": 2 },
      secondary_sample_size: 0, // 0 = 모든 엔진에 질문 전부
      ...(design?.competitors?.length ? {} : { allow_no_competitors: true }),
    },
  };
  if (personas.length) config.personas = personas;
  if (design?.location_tiers?.length) config.location_tiers = design.location_tiers;
  if (design?.value_axes?.length) config.value_axes = design.value_axes;
  if (state.customer_answers?.differentiators_confirmed?.length) {
    config.differentiators = state.customer_answers.differentiators_confirmed;
  }
  if (ownedUrlPrefixes.length) config.owned_url_prefixes = ownedUrlPrefixes;
  if (domains.length) {
    config.brand_url = domains[0];
    config.domains = domains;
    config.official_domains = domains;
  }
  if (design?.notes) config.site_notes = design.notes;
  // geo_audit 는 넣지 않는다 — 측정 여부와 비용 상한은 일꾼(ops.tick geo_cfg_for)이 정한다.
  return config;
}
