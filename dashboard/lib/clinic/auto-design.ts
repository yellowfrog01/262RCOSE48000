import { resolveFinalItems, resolveSiteUrls } from "../onboarding/generate";
import {
  MeasurementDesignSchema,
  REQUIRED_FIELDS,
  type CustomerAnswers,
  type MeasurementDesign,
  type OnboardingStatus,
  type OnboardingView,
  type RequiredFieldId,
} from "../onboarding/contracts";

/**
 * 운영자 확정 단계를 대신하는 자동 측정 설계. 결정적 코드이고 유료 호출이 없다.
 * 빠진 사실은 지어내지 않고 missing 으로 돌려준다 — 진료과목을 조사 항목에서 추측하지 않는다.
 */

/** 경쟁사 상한. pipeline DEFAULT_COMPETITOR_LIMIT(04 competitor_limit 기본값)와 같다. */
export const COMPETITOR_LIMIT = 5;

const MAX_REGIONS = 3;

const GENERIC_WORDS = new Set(
  [
    "의원", "병원", "한의원", "치과", "내과", "외과", "피부과", "안과", "소아과", "소아청소년과",
    "이비인후과", "산부인과", "비뇨기과", "비뇨의학과", "정형외과", "신경외과", "성형외과", "흉부외과",
    "가정의학과", "신경과", "정신과", "정신건강의학과", "재활의학과", "마취통증의학과", "통증의학과",
    "영상의학과", "응급의학과", "치과의원", "치과병원", "한방병원", "요양병원", "종합병원", "대학병원",
    "클리닉", "의료원", "보건소", "메디컬", "메디컬센터",
    "clinic", "clinics", "hospital", "medical", "medical center", "doctor", "doctors",
    "dental", "dentist", "dentistry", "dermatology", "pediatrics", "internal medicine",
    "family medicine", "orthopedics", "ophthalmology", "korean medicine", "oriental medicine",
  ],
);

const compact = (text: string) => text.replace(/\s+/g, "").toLowerCase();

/** 그 말만으로는 어느 병원인지 알 수 없는 별칭. 측정 때 남의 병원까지 자기 병원으로 잡힌다. */
export function isGenericAlias(alias: string): boolean {
  const text = alias.trim().toLowerCase().replace(/\s+/g, " ");
  return Array.from(text).length < 2 || GENERIC_WORDS.has(text);
}

const NOT_A_NAME = /^(없|모름|몰라|모르|딱히|잘 모)|(요|다|음|죠|까|네)$|경쟁|업체|온라인|대형/;

/** 자유 서술에서 이름처럼 보이는 줄만 받는다. 문장은 버린다 — 모르는 이름을 만들지 않기 위함이다. */
function parseCompetitorNames(text: string): string[] {
  return text
    .split(/[\n,，、/;·]+/)
    .map((part) => part.replace(/[(（].*$/, "").trim())
    .filter(
      (part) =>
        Array.from(part).length <= 30 &&
        (part.match(/\s/g)?.length ?? 0) <= 1 &&
        !NOT_A_NAME.test(part) &&
        !isGenericAlias(part),
    );
}

const ADDRESS_REGION =
  /((?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충청|충북|충남|전라|전북|전남|경상|경북|경남|제주)[가-힣]*)\s+([가-힣]+(?:시|군|구))(?:\s+([가-힣]+구))?/;

function regionFromAddress(lines: string[]): string | null {
  for (const line of lines) {
    const match = line.match(ADDRESS_REGION);
    if (match) return match.slice(1).filter(Boolean).join(" ");
  }
  return null;
}

/**
 * 질문 생성 프롬프트에 들어가는 값 정리. 첫 줄만 쓰고 제어·서식 문자를 지운다 —
 * 줄바꿈으로 프롬프트 구조를 흔들거나 보이지 않는 글자를 숨길 수 없게 한다.
 */
function cleanFact(value: string): string {
  return value
    .split(/[\r\n\u0085\u2028\u2029]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 1)
    .join("")
    .replace(/\t/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const cleanFacts = (values: string[]) => values.map(cleanFact).filter(Boolean);

function resolveRegions(finals: Map<string, string[]>): string[] {
  const direct = cleanFacts(finals.get("region") ?? []);
  if (direct.length) return direct.slice(0, MAX_REGIONS);
  const parsed = regionFromAddress(cleanFacts(finals.get("address") ?? []));
  if (parsed) return [parsed];
  return cleanFacts(finals.get("coverage_area") ?? []).slice(0, MAX_REGIONS);
}

function uniqueBy(values: string[], key: (value: string) => string): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const k = key(value);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function resolveBrandKeywords(state: OnboardingView, finals: Map<string, string[]>): string[] {
  const named = cleanFacts([
    state.display_name,
    ...(finals.get("aliases") ?? []),
    ...(finals.get("brand_keywords") ?? []),
  ]).filter((value) => !isGenericAlias(value));
  return uniqueBy(named, compact).slice(0, 50);
}

function resolveCompetitors(
  state: OnboardingView,
  finals: Map<string, string[]>,
  brandKeywords: string[],
  limit: number,
): string[] {
  const own = new Set([state.display_name, ...brandKeywords].map(compact));
  const names = cleanFacts([
    // 고객이 말한 곳이 먼저다.
    ...parseCompetitorNames(state.customer_answers?.competition_text ?? ""),
    ...(state.research?.competitors ?? []).map((candidate) => candidate.name),
    ...(finals.get("local_competitors") ?? []).flatMap(parseCompetitorNames),
  ]).filter((name) => !isGenericAlias(name) && !own.has(compact(name)));
  return uniqueBy(names, compact).slice(0, limit);
}

export type AutoDesignResult =
  | { ok: true; design: MeasurementDesign }
  | { ok: false; missing: string[] };

export function buildAutoDesign(
  state: OnboardingView,
  { competitorLimit = COMPETITOR_LIMIT }: { competitorLimit?: number } = {},
): AutoDesignResult {
  const finals = resolveFinalItems(state.research, state.customer_answers);
  const regions = resolveRegions(finals);
  const specialty = cleanFacts(finals.get("specialty") ?? finals.get("category") ?? [])[0] ?? "";
  const brandKeywords = resolveBrandKeywords(state, finals);

  const missing: RequiredFieldId[] = [];
  if (!regions.length) missing.push("region");
  if (!specialty) missing.push("specialty");
  if (!resolveSiteUrls(finals).length) missing.push("website");
  if (!brandKeywords.length) missing.push("brand_name");
  if (missing.length) return { ok: false, missing };

  const competitors = resolveCompetitors(state, finals, brandKeywords, competitorLimit);
  return {
    ok: true,
    design: MeasurementDesignSchema.parse({
      category: specialty.slice(0, 120),
      competitors: competitors.map((name) => ({ name: name.slice(0, 120), keywords: [] })),
      location_tiers: regions.map((name, index) => ({
        name: name.slice(0, 60),
        type: "district",
        weight: index === 0 ? 8 : 4,
      })),
      value_axes: [],
      brand_keywords: brandKeywords,
      notes: competitors.length
        ? ""
        : "경쟁 병원을 찾지 못함 — 병원 비교 질문 없이 중립 질문으로 대체해 측정",
    }),
  };
}

/** 고객 화면용 — 지금 답변 기준으로 아직 빠진 필수 항목. */
export function missingRequiredFields(state: OnboardingView): RequiredFieldId[] {
  const result = buildAutoDesign(state);
  return result.ok ? [] : (result.missing as RequiredFieldId[]);
}

type Transition = (
  brand: string,
  from: OnboardingStatus[],
  to: OnboardingStatus,
  expectedVersion: number,
  patch?: Record<string, unknown>,
) => Promise<OnboardingView>;

export interface SubmitResult {
  status: number;
  body: Record<string, unknown>;
}

const EDITABLE: OnboardingStatus[] = ["awaiting_customer", "submitted"];

/**
 * 제출 처리. 필수 항목이 다 있으면 설계를 저장하고 generating 으로 보내고, 빠졌으면 답변만 저장해
 * awaiting_customer 에 둔다(고객이 적은 내용을 잃지 않게). 메일 없이 응답으로 바로 알려준다 —
 * 고객이 그 화면에 있기 때문이다. 유료 호출은 없다.
 */
export async function submitOnboardingAnswers(
  state: OnboardingView,
  answers: CustomerAnswers,
  version: number,
  actorId: string,
  transition: Transition,
): Promise<SubmitResult> {
  const now = new Date().toISOString();
  const result = buildAutoDesign({ ...state, customer_answers: answers });
  if (!result.ok) {
    const next = await transition(state.brand_slug, EDITABLE, "awaiting_customer", version, {
      customer_answers: answers,
    });
    return {
      status: 422,
      body: {
        error: "missing_required",
        missing: result.missing,
        missing_labels: result.missing.map(
          (id) => REQUIRED_FIELDS.find((field) => field.id === id)?.label ?? id,
        ),
        state: next,
      },
    };
  }
  const next = await transition(state.brand_slug, EDITABLE, "generating", version, {
    customer_answers: answers,
    submitted_at: now,
    measurement_design: result.design,
    confirmed_by: actorId,
    confirmed_at: now,
  });
  return {
    status: 200,
    body: {
      ok: true,
      state: next,
      warnings: result.design.competitors.length ? [] : ["no_competitors"],
    },
  };
}
