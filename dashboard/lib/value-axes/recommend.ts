import Anthropic from "@anthropic-ai/sdk";
import { loadBrandConfig } from "../report/data";
import { loadFactbook } from "../brands/factbook";
import {
  BrandValueAxisSchema,
  UNIVERSAL_AXES,
  MAX_BRAND_AXES,
  type BrandValueAxis,
} from "./contracts";

/**
 * 브랜드 축 후보 자동 도출 — 팩트북(확인된 사실)·brand_config(제품 설명·페르소나)를
 * 근거로 haiku 가 후보를 제안하고, 담당자가 선택·수정해 확정한다.
 *
 * 원칙: 후보마다 evidence(어떤 사실에서 나왔는지)를 반드시 붙인다. 근거 없는
 * 축은 질문 생성에서 유도 질문을 만들 위험이 있으므로 제안 자체를 금지한다.
 */

// haiku-5-5 는 생각(thinking)이 기본으로 켜지고 그 토큰이 max_tokens 에 들어간다. 생각 없이 돌던
// haiku-4-5 와 가깝게 effort 를 low 로 두고, 생각할 몫과 늘어난 토크나이저(약 +30%)만큼 상한을 넉넉히 잡는다.
const RECOMMEND_MODEL = "claude-haiku-5-5";
const RECOMMEND_MAX_TOKENS = 4096;

const RECOMMEND_SCHEMA = {
  type: "object",
  properties: {
    candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "소문자 영문 슬러그 (예: rental_cost, ems_tech). 보편 축 id와 중복 금지.",
          },
          label: { type: "string", description: "한국어 축 이름, 12자 이내" },
          description: {
            type: "string",
            description: "이 축이 시험하는 소비자 질문의 결 — 한 문장",
          },
          evidence: {
            type: "string",
            description: "근거가 된 팩트북/설정의 사실 — 출처를 알 수 있게 한 문장",
          },
          keywords: {
            type: "array",
            items: { type: "string" },
            description: "이 축 질문에 등장할 소비자 어휘 4~8개",
          },
        },
        required: ["id", "label", "description", "evidence", "keywords"],
        additionalProperties: false,
      },
    },
  },
  required: ["candidates"],
  additionalProperties: false,
} as const;

const SYSTEM = `너는 브랜드의 확인된 사실에서 "AI 검색 시대에 이 브랜드가 어필해야 할 가치 축"을 도출하는 전략가다.

가치 축 = 소비자가 이 카테고리 제품을 고를 때 실제로 따지는 판단 기준 중, 이 브랜드가 근거를 가지고 어필할 수 있는 것.

규칙:
1. 반드시 제공된 사실(팩트북·제품 설명)에 근거가 있는 축만 제안한다. 근거 없는 축 제안 금지.
2. 아래 보편 축과 겹치는 축은 제안하지 않는다 — 보편 축의 "이 브랜드다운 구체화"라면 그 구체성이 드러나는 이름으로 제안한다 (예: 보편 '가격/가성비'가 아니라 '렌탈 비용 구조').
3. 축 이름은 소비자 언어로 짓는다. 마케팅 슬로건("혁신 기술") 금지.
4. 3~5개만 제안하고, 근거가 강한 순으로 정렬한다.
5. keywords 는 소비자가 질문에 실제로 쓸 단어(브랜드명 제외).`;

export interface AxisRecommendation extends BrandValueAxis {
  /** 스키마 검증을 통과하지 못해 담당자 확인이 필요한 상태 */
  valid: boolean;
}

export function axisRecommendAvailable(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic();
  return client;
}

export async function recommendBrandAxes(
  brand: string,
): Promise<AxisRecommendation[]> {
  if (!axisRecommendAvailable()) {
    throw new Error("axis_recommend_unavailable");
  }
  const [config, factbookState] = await Promise.all([
    loadBrandConfig(brand),
    loadFactbook(brand).catch(() => null),
  ]);
  const factbook =
    factbookState && factbookState.availability ? factbookState.factbook.payload : null;

  const universalBlock = UNIVERSAL_AXES.map(
    (axis) => `- ${axis.id} (${axis.label}): ${axis.description}`,
  ).join("\n");
  const personas = (config?.personas ?? [])
    .map((persona) => persona?.desc)
    .filter(Boolean)
    .join(" / ");

  const userText = [
    `브랜드: ${config?.brand_name ?? brand}`,
    `카테고리: ${config?.product_category ?? "(미상)"}`,
    config?.product_description ? `제품 설명: ${config.product_description}` : "",
    personas ? `타깃 페르소나: ${personas}` : "",
    "",
    "확인된 사실(팩트북):",
    factbook
      ? [
          factbook.products.length ? `- 제품: ${factbook.products.join(" | ")}` : "",
          factbook.certifications.length
            ? `- 인증: ${factbook.certifications.join(" | ")}`
            : "",
          factbook.claims.length ? `- 허용 주장: ${factbook.claims.join(" | ")}` : "",
          factbook.restrictions.length
            ? `- 금지 표현: ${factbook.restrictions.join(" | ")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n") || "(팩트북 비어 있음)"
      : "(팩트북 미확인 — 제품 설명만 근거로 사용)",
    "",
    "이미 고정된 보편 축 (제안 금지):",
    universalBlock,
  ]
    .filter(Boolean)
    .join("\n");

  const res = await getClient().messages.create({
    model: RECOMMEND_MODEL,
    max_tokens: RECOMMEND_MAX_TOKENS,
    system: SYSTEM,
    messages: [{ role: "user", content: userText }],
    output_config: { effort: "low", format: { type: "json_schema", schema: RECOMMEND_SCHEMA } },
  });
  const text =
    res.content.find((block): block is Anthropic.TextBlock => block.type === "text")
      ?.text ?? "";
  const parsed = JSON.parse(text) as { candidates: unknown[] };

  const out: AxisRecommendation[] = [];
  for (const candidate of parsed.candidates.slice(0, MAX_BRAND_AXES)) {
    const validated = BrandValueAxisSchema.safeParse({
      ...(candidate as Record<string, unknown>),
      weight: 2,
    });
    if (validated.success) {
      out.push({ ...validated.data, valid: true });
    } else {
      // id 충돌·형식 위반 후보도 버리지 않고 표시 — 담당자가 고쳐서 채택할 수 있게.
      const raw = candidate as Record<string, unknown>;
      out.push({
        id: String(raw.id ?? "").trim() || "invalid_axis",
        label: String(raw.label ?? "").trim() || "(이름 없음)",
        description: String(raw.description ?? "").trim(),
        evidence: String(raw.evidence ?? "").trim(),
        keywords: Array.isArray(raw.keywords)
          ? raw.keywords.map((keyword) => String(keyword).trim()).filter(Boolean).slice(0, 20)
          : [],
        weight: 2,
        valid: false,
      });
    }
  }
  return out;
}
