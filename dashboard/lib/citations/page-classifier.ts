// 인용 페이지 분류기 — 구조화 신호 추출 + 휴리스틱 폴백 + Claude Haiku LLM 분류.
// 스크래퍼(scrape-citations.ts)에서 사용. 결과는 citation_pages.json 에 캐시.
// 서버/스크립트 전용 (Anthropic SDK + fs 기반 citations.ts 의존) — 클라이언트 번들 금지.
import Anthropic from "@anthropic-ai/sdk";
import { inferContentForm } from ".";

// 콘텐츠 유형 enum — lib/citations/index.ts FORM_META 키와 일치.
export const FORM_KEYS = [
  "ranked_list",
  "comparison",
  "detail",
  "catalog",
  "pricing",
  "guide",
  "editorial",
  "homepage",
  "etc",
] as const;
export type FormKey = (typeof FORM_KEYS)[number];

export const FORM_LABELS: Record<FormKey, string> = {
  ranked_list: "랭킹·추천 리스트",
  comparison: "비교",
  detail: "상품 상세",
  catalog: "카탈로그·목록",
  pricing: "가격·구매처",
  guide: "가이드·문서",
  editorial: "에디토리얼",
  homepage: "브랜드 홈",
  etc: "기타",
};

export type Subject = "ours" | "competitor" | "neutral";

// ── (a) 구조화 신호 추출 (LLM 불필요) ────────────────────────────────────
export interface Signals {
  title: string;
  h1: string;
  ogType: string;
  ogTitle: string;
  metaDesc: string;
  schemaTypes: string[]; // JSON-LD @type 값들
  productName: string; // schema.org Product name (있으면)
}

function attr(html: string, re: RegExp): string {
  const m = html.match(re);
  return m ? m[1].trim() : "";
}

function collectSchemaTypes(node: unknown, types: Set<string>, names: { v: string }): void {
  if (Array.isArray(node)) {
    for (const n of node) collectSchemaTypes(n, types, names);
    return;
  }
  if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    const t = o["@type"];
    if (typeof t === "string") types.add(t);
    else if (Array.isArray(t)) for (const x of t) if (typeof x === "string") types.add(x);
    if (!names.v && (types.has("Product") || t === "Product") && typeof o.name === "string") {
      names.v = o.name.trim();
    }
    for (const v of Object.values(o)) collectSchemaTypes(v, types, names);
  }
}

export function extractSignals(html: string): Signals {
  const types = new Set<string>();
  const productName = { v: "" };
  // JSON-LD 블록 파싱
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = ldRe.exec(html))) {
    try {
      collectSchemaTypes(JSON.parse(m[1].trim()), types, productName);
    } catch {
      // 깨진 JSON-LD 무시
    }
  }
  return {
    title: attr(html, /<title[^>]*>([\s\S]*?)<\/title>/i),
    h1: attr(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i).replace(/<[^>]+>/g, " ").trim(),
    ogType: attr(html, /<meta[^>]+property=["']og:type["'][^>]+content=["']([^"']*)["']/i),
    ogTitle: attr(html, /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i),
    metaDesc: attr(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i),
    schemaTypes: Array.from(types),
    productName: productName.v,
  };
}

// ── (b) 휴리스틱 form (LLM 미사용/실패 시) ────────────────────────────────
// schema.org @type / og:type → form 매핑 우선, 없으면 기존 url+title 규칙.
function schemaToForm(signals: Signals, bucketKey: string): FormKey | null {
  const t = signals.schemaTypes.map((s) => s.toLowerCase());
  const has = (x: string) => t.includes(x.toLowerCase());
  if (has("Product") || has("ProductGroup") || has("Offer")) return "detail";
  if (has("ItemList") || has("OfferCatalog") || has("CollectionPage")) return "ranked_list";
  if (has("FAQPage") || has("HowTo") || has("TechArticle")) return "guide";
  if (has("NewsArticle") || has("Article") || has("BlogPosting") || has("Report") || has("Review"))
    return "editorial";
  if (has("WebSite") || has("Organization") || has("AboutPage")) return "homepage";
  const og = signals.ogType.toLowerCase();
  if (og === "product") return "detail";
  if (og === "article") return "editorial";
  if (og === "website" && (bucketKey === "official" || bucketKey === "")) return "homepage";
  return null;
}

export function heuristicForm(
  signals: Signals,
  url: string,
  title: string,
  bucketKey: string,
): { key: FormKey; label: string } {
  const sk = schemaToForm(signals, bucketKey);
  if (sk) return { key: sk, label: FORM_LABELS[sk] };
  const f = inferContentForm(url, title || signals.title, bucketKey);
  const key = (FORM_KEYS as readonly string[]).includes(f.key) ? (f.key as FormKey) : "etc";
  return { key, label: FORM_LABELS[key] };
}

// ── (c) LLM 분류 (Claude Haiku) ──────────────────────────────────────────
export interface BrandContext {
  ourNames: string[]; // 자사 명칭 + 모든 별칭
  competitors: string[]; // 등록 경쟁사 이름(라이브)
  productCategory?: string; // 제품/서비스 카테고리 — 프롬프트 그라운딩 예시 일반화용
}

export interface Classification {
  subject: Subject;
  competitor: string | null;
  form: { key: FormKey; label: string };
  confidence: number;
  classifiedBy: "llm" | "heuristic";
}

// 구조화 출력 raw JSON Schema (zod 헬퍼 버전충돌 회피 — messages.create + 수동 파싱).
const CLASSIFY_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string", enum: ["ours", "competitor", "neutral"] },
    competitor: { type: "string", description: "subject가 competitor면 경쟁사 이름, 아니면 빈 문자열" },
    form: { type: "string", enum: [...FORM_KEYS] },
    confidence: { type: "number" },
  },
  required: ["subject", "competitor", "form", "confidence"],
  additionalProperties: false,
} as const;

export function llmAvailable(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

// haiku-5-5 는 생각(thinking)이 기본으로 켜지고 그 토큰이 max_tokens 에 들어간다. 생각 없이 돌던
// haiku-4-5 와 가깝게 effort 를 low 로 두고, 생각할 몫과 늘어난 토크나이저(약 +30%)만큼 상한을 넉넉히 잡는다.
const CLASSIFY_MODEL = "claude-haiku-5-5";
const CLASSIFY_EFFORT = "low" as const;
const CLASSIFY_MAX_TOKENS = 2048;
const BATCH_CLASSIFY_MAX_TOKENS = 8192;

let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic();
  return client;
}

function buildSystem(productCategory?: string): string {
  const category = (productCategory || "").trim();
  const categoryPhrase = category ? `같은 카테고리(${category})` : "같은 카테고리";
  return `너는 한국어 커머스/콘텐츠 페이지를 분석해 (1) 이 페이지가 *주로* 어느 브랜드를 다루는지(주체)와 (2) 콘텐츠 형식(유형)을 분류하는 전문가다.

주체(subject) 판정 규칙:
- "ours": 페이지가 주로 자사 제품/브랜드를 다룸 (제목·본문의 중심 주제가 자사).
- "competitor": 페이지가 주로 **제공된 등록 경쟁사 목록에 있는** 브랜드를 다룸.
- "neutral": 자사도, 등록 경쟁사 목록의 브랜드도 아닌 경우. **목록에 없는 다른 브랜드는 설령 ${categoryPhrase}의 경쟁 제품·서비스라도 절대 competitor로 분류하지 말고 neutral 로 분류한다.**
- **[중요] 그라운딩 규칙: 페이지 제목·본문에 자사명(또는 등록 경쟁사명)이 *실제로 글자 그대로* 등장하지 않으면, ${categoryPhrase}의 유사 제품·서비스라도 절대 ours/competitor 로 보지 말고 neutral 로 분류한다. "같은 종류다"라는 이유만으로 자사·경쟁사로 단정하지 말 것. 확신이 서지 않으면 neutral.**
- 마켓플레이스/비교 플랫폼의 상품·상품군 상세는 그 *상품의 브랜드(판매 주체)* 기준으로 판정한다 — 그 상품이 자사·등록경쟁사 것임이 명시될 때만 ours/competitor, 단순히 같은 카테고리의 타사 상품이면 neutral.
- 스쳐 지나가는 1회 언급은 주체로 보지 않는다. "주로 다루는" 대상만.
- 명칭 변형(띄어쓰기/영문/별칭)을 같은 브랜드로 인식하라. 단 글자가 다른 별개 브랜드는 구분하라(예: "닥터케어"≠"닥터케이").
- competitor 필드: subject가 "competitor"일 때만 제공된 목록의 정확한 이름, 아니면 빈 문자열.

유형(form) enum: ranked_list(추천/베스트 N선 리스트), comparison(A vs B 비교), detail(상품 상세 PDP), catalog(카테고리/목록), pricing(가격/구매처), guide(사용법/가이드/FAQ/총정리), editorial(기사/뉴스/블로그/리뷰/후기), homepage(브랜드 홈/소개), etc(기타).

confidence는 0~1.`;
}

// LLM raw 출력 → 검증된 Classification (form key 검증 + 등록 목록 그라운딩).
// 단건·배치가 동일 규칙을 공유한다.
function normalizeClassification(
  out: { subject: Subject; competitor?: string; form: string; confidence: number },
  ctx: BrandContext,
): Classification {
  const key = (FORM_KEYS as readonly string[]).includes(out.form) ? (out.form as FormKey) : "etc";
  let subject = out.subject;
  let comp = subject === "competitor" ? (out.competitor?.trim() || null) : null;
  // 등록 목록 그라운딩 — LLM이 목록 밖 이름(자사명 포함)을 competitor 로 뱉으면 무효.
  if (subject === "competitor" && (!comp || !ctx.competitors.includes(comp))) {
    subject = "neutral";
    comp = null;
  }
  return {
    subject,
    competitor: comp,
    form: { key, label: FORM_LABELS[key] },
    confidence: Math.max(0, Math.min(1, Number(out.confidence) || 0)),
    classifiedBy: "llm",
  };
}

export interface ClassifyInput {
  url: string;
  title: string;
  signals: Signals;
  bodyExcerpt: string;
}

function pageLines(input: ClassifyInput, excerptChars: number): string[] {
  return [
    `URL: ${input.url}`,
    `제목: ${input.title || input.signals.title}`,
    input.signals.h1 ? `H1: ${input.signals.h1}` : "",
    input.signals.ogTitle ? `og:title: ${input.signals.ogTitle}` : "",
    input.signals.metaDesc ? `메타설명: ${input.signals.metaDesc}` : "",
    input.signals.schemaTypes.length ? `schema.org @type: ${input.signals.schemaTypes.join(", ")}` : "",
    input.signals.productName ? `상품명(schema): ${input.signals.productName}` : "",
    `본문 발췌:\n${input.bodyExcerpt.slice(0, excerptChars)}`,
  ].filter(Boolean);
}

export async function classifyWithLLM(
  input: ClassifyInput,
  ctx: BrandContext,
): Promise<Classification | null> {
  if (!llmAvailable()) return null;
  const userText = [
    ...pageLines(input, 1500).slice(0, -1),
    `자사 명칭(별칭 포함): ${ctx.ourNames.join(" / ") || "(없음)"}`,
    `등록 경쟁사: ${ctx.competitors.join(" / ") || "(없음)"}`,
    "",
    `본문 발췌:\n${input.bodyExcerpt.slice(0, 1500)}`,
  ].join("\n");

  try {
    const res = await getClient().messages.create({
      model: CLASSIFY_MODEL,
      max_tokens: CLASSIFY_MAX_TOKENS,
      system: buildSystem(ctx.productCategory),
      messages: [{ role: "user", content: userText }],
      output_config: { effort: CLASSIFY_EFFORT, format: { type: "json_schema", schema: CLASSIFY_SCHEMA } },
    });
    const text = res.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
    const out = JSON.parse(text) as {
      subject: Subject;
      competitor?: string;
      form: string;
      confidence: number;
    };
    return normalizeClassification(out, ctx);
  } catch (e) {
    console.warn("[classify] LLM 분류 실패, 휴리스틱 폴백:", e instanceof Error ? e.message : e);
    return null;
  }
}

// ── 배치 분류 — 여러 페이지를 한 콜로 (시스템 프롬프트 공유 + 발췌 축소로 비용 -55%).
// 2026-07-29 실험: 단건 대비 주체 일치 88%, 불일치는 경계 사례(심판 판정 단건 2:배치 1).
// 저신뢰(confidence < BATCH_RETRY_CONFIDENCE) 항목은 호출부가 단건으로 재분류한다.
export const BATCH_SIZE = 10;
export const BATCH_EXCERPT_CHARS = 800;
export const BATCH_RETRY_CONFIDENCE = 0.6;

const BATCH_CLASSIFY_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer", description: "입력의 페이지 번호" },
          ...CLASSIFY_SCHEMA.properties,
        },
        required: ["id", "subject", "competitor", "form", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
} as const;

export async function classifyWithLLMBatch(
  inputs: ClassifyInput[],
  ctx: BrandContext,
): Promise<(Classification | null)[]> {
  if (!llmAvailable() || inputs.length === 0) return inputs.map(() => null);
  const body = inputs
    .map((input, i) => [`### 페이지 ${i}`, ...pageLines(input, BATCH_EXCERPT_CHARS)].join("\n"))
    .join("\n\n");
  const userText = [
    `자사 명칭(별칭 포함): ${ctx.ourNames.join(" / ") || "(없음)"}`,
    `등록 경쟁사: ${ctx.competitors.join(" / ") || "(없음)"}`,
    "",
    body,
  ].join("\n");
  try {
    const res = await getClient().messages.create({
      model: CLASSIFY_MODEL,
      max_tokens: BATCH_CLASSIFY_MAX_TOKENS,
      system:
        buildSystem(ctx.productCategory) +
        "\n\n여러 페이지가 주어진다. 각 페이지를 독립적으로 판정해 id(페이지 번호)와 함께 items 배열로 반환하라. 페이지 간 정보를 섞지 마라.",
      messages: [{ role: "user", content: userText }],
      output_config: { effort: CLASSIFY_EFFORT, format: { type: "json_schema", schema: BATCH_CLASSIFY_SCHEMA } },
    });
    const text = res.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
    const parsed = JSON.parse(text) as {
      items?: { id: number; subject: Subject; competitor?: string; form: string; confidence: number }[];
    };
    const out: (Classification | null)[] = inputs.map(() => null);
    for (const item of parsed.items ?? []) {
      if (Number.isInteger(item.id) && item.id >= 0 && item.id < inputs.length) {
        out[item.id] = normalizeClassification(item, ctx);
      }
    }
    return out;
  } catch (e) {
    console.warn("[classify] 배치 분류 실패, 항목별 폴백:", e instanceof Error ? e.message : e);
    return inputs.map(() => null);
  }
}
