import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { readArtifactText } from "../runs/artifacts";
import { loadBrandConfig } from "../report/data";
import { sha256 } from "./hash";
import {
  factbookNeedsConfirmation,
  loadFactbook,
  type FactbookPayload,
} from "../brands/factbook";
import { brandsRoots, isValidSlug } from "../paths";

const NamedFactSchema = z
  .object({
    name: z.string().min(1).max(500),
    name_en: z.string().max(500).optional(),
    category: z.string().max(500).optional(),
    issuer: z.string().max(500).optional(),
    year: z.number().int().optional().nullable(),
    scope: z.string().max(2_000).optional(),
  });

const KnowledgeExtraSchema = z
  .object({
    brand_id: z.string().optional(),
    brand_name_aliases: z.array(z.string()).default([]),
    legal_entity: z.string().optional(),
    founding_year: z.number().int().optional(),
    founder: z.string().optional(),
    hq_address: z.string().optional(),
    industry: z.string().optional(),
    products: z.array(NamedFactSchema).default([]),
    certifications: z.array(NamedFactSchema).default([]),
    awards: z.array(NamedFactSchema).default([]),
    press: z
      .array(
        z
          .object({
            media: z.string().min(1).max(500),
            date: z.string().max(100).optional(),
            url: z.string().url(),
            title: z.string().max(1_000).optional(),
          }),
      )
      .default([]),
    metrics: z
      .array(
        z
          .object({
            key: z.string().min(1).max(500),
            value: z.string().min(1).max(2_000),
            as_of: z.string().max(100).optional(),
            source: z.string().max(500).optional(),
          }),
      )
      .default([]),
    same_as: z.array(z.string().url()).default([]),
    group_companies: z.array(NamedFactSchema).default([]),
    guard_rules: z
      .array(
        z
          .object({
            trigger: z.string().min(1).max(1_000),
            rule: z.string().min(1).max(3_000),
            severity: z.enum(["block", "warn"]).optional(),
          }),
      )
      .default([]),
    canonical_definition: z
      .object({
        category: z.string().max(1_000).optional(),
        statement: z.string().min(1).max(5_000),
      })
      .optional(),
    contact_email: z.string().email().optional(),
    version: z.string().max(100).optional(),
  });

const MAX_KNOWLEDGE_FILE_BYTES = 250_000;
const MAX_KNOWLEDGE_CONTEXT_BYTES = 100_000;

export class ContentKnowledgeInvalidError extends Error {
  readonly code = "content_knowledge_invalid";

  constructor(cause?: unknown) {
    super("brand content knowledge is invalid", { cause });
    this.name = "ContentKnowledgeInvalidError";
  }
}

export interface ContentKnowledgePacket {
  brandName: string;
  context: string;
  allowedExternalUrls: string[];
  /** 브랜드 공식 사이트 URL — 마무리 CTA 카드에 쓴다. 없으면 null. */
  officialUrl: string | null;
  hash: string;
  /** 고객 확인이 최신인 팩트북이 지식에 병합됐는가 — planner 근거 입력과 동일 기준. */
  factbookConfirmed: boolean;
  /** 발행 전 자동 검사 대상 금지 표현(팩트북 restrictions). 미확정이어도 안전 가드는 유지. */
  restrictions: string[];
  /** 브랜드명·별칭·제품명 — QA의 "자사 중심 unit" 분류와 제목 규칙 검사 기준. */
  brandTerms: string[];
  /**
   * 수치 검증용 근거 전문 — 지식 context + 팩트북 전 섹션(미확정 포함).
   * 미확정 항목은 "쓸 수 있는 사실"로 병합되진 않지만, 운영자가 이미 적어 둔
   * 수치까지 미근거로 경고하는 소음은 막는다.
   */
  factReferenceText: string;
}

/**
 * 확인된 팩트북만 "쓸 수 있는 사실"로 병합한다. 미확정 팩트북의 사실은
 * 지식에 넣지 않되(§: 확인된 사실만 사용), 금지 표현(restrictions)은 안전
 * 가드이므로 확정 여부와 무관하게 항상 전달한다.
 */
async function loadFactbookForKnowledge(brand: string): Promise<{
  confirmed: boolean;
  payload: FactbookPayload | null;
  restrictions: string[];
  /** 확정 여부와 무관한 전 섹션 원문 — 수치 검증 근거로만 쓴다. */
  referenceEntries: string[];
}> {
  try {
    const state = await loadFactbook(brand);
    if (!state.availability) {
      return { confirmed: false, payload: null, restrictions: [], referenceEntries: [] };
    }
    const confirmed = !factbookNeedsConfirmation(state.factbook);
    const full = state.factbook.payload;
    return {
      confirmed,
      payload: confirmed ? full : null,
      restrictions: full.restrictions,
      referenceEntries: [
        ...full.naming,
        ...full.products,
        ...full.certifications,
        ...full.claims,
        ...full.notes,
      ],
    };
  } catch (error) {
    console.error("[content-knowledge] factbook load failed", { brand, error });
    return { confirmed: false, payload: null, restrictions: [], referenceEntries: [] };
  }
}

/**
 * GEO 점수기(lib/content/geo-score.ts)용 브랜드 컨텍스트 — 클라이언트로 내려보내는
 * 최소 정보(브랜드명·결정 정의·인증명)만 담는다. KB가 없거나 깨져도 fail-soft.
 */
export async function loadGeoScoringContext(brand: string): Promise<{
  brandName: string;
  canonicalDefinition: string | null;
  certificationKeywords: string[];
}> {
  let config: Awaited<ReturnType<typeof loadBrandConfig>> = null;
  let kb: z.infer<typeof KnowledgeExtraSchema> | null = null;
  try {
    config = await loadBrandConfig(brand);
  } catch {
    // 브랜드 설정 없이도 점수기는 동작해야 한다
  }
  try {
    const parsed = KnowledgeExtraSchema.safeParse(await readKnowledgeExtra(brand));
    if (parsed.success) kb = parsed.data;
  } catch {
    // KB 손상은 생성 경로에서 별도로 드러난다 — 점수기는 기본값으로 진행
  }
  const certificationKeywords = Array.from(
    new Set(
      [...(kb?.certifications ?? []), ...(kb?.awards ?? [])]
        .flatMap((fact) => [fact.name, fact.name_en ?? ""])
        .map((name) => name.trim())
        .filter((name) => name.length >= 2),
    ),
  );
  return {
    brandName: config?.brand_name || brand,
    canonicalDefinition: kb?.canonical_definition?.statement ?? null,
    certificationKeywords,
  };
}

async function readKnowledgeExtra(brand: string): Promise<unknown | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, brand, "brand_kb_extra.json");
    let stat;
    try {
      stat = await fs.stat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new ContentKnowledgeInvalidError(error);
    }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_KNOWLEDGE_FILE_BYTES) {
      throw new ContentKnowledgeInvalidError();
    }
    try {
      return JSON.parse(await fs.readFile(candidate, "utf8")) as unknown;
    } catch (error) {
      throw new ContentKnowledgeInvalidError(error);
    }
  }

  const raw = await readArtifactText(
    path.posix.join("brands", brand, "brand_kb_extra.json"),
  );
  if (!raw) return null;
  if (Buffer.byteLength(raw, "utf8") > MAX_KNOWLEDGE_FILE_BYTES) {
    throw new ContentKnowledgeInvalidError();
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new ContentKnowledgeInvalidError(error);
  }
}

function normalizedOfficialUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    return url.toString();
  } catch {
    return null;
  }
}

export async function loadContentKnowledge(
  brand: string,
): Promise<ContentKnowledgePacket> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const [config, rawExtra, factbook] = await Promise.all([
    loadBrandConfig(brand),
    readKnowledgeExtra(brand),
    loadFactbookForKnowledge(brand),
  ]);
  const extra = KnowledgeExtraSchema.safeParse(rawExtra);
  if (rawExtra !== null && !extra.success) {
    throw new ContentKnowledgeInvalidError(extra.error);
  }
  const kb = extra.success ? extra.data : null;
  const brandName = config?.brand_name || brand;
  const officialUrl = normalizedOfficialUrl(config?.brand_url);
  const allowedExternalUrls = Array.from(
    new Set(
      [
        officialUrl,
        ...(kb?.same_as ?? []),
        ...(kb?.press.map((row) => row.url) ?? []),
      ].filter((value): value is string => Boolean(value)),
    ),
  ).sort();

  const publishableKnowledge = {
    brand: {
      id: brand,
      name: brandName,
      english_name: config?.brand_name_en,
      official_url: officialUrl,
      aliases: [
        ...(config?.brand_keywords ?? []),
        ...(kb?.brand_name_aliases ?? []),
      ],
      category: config?.product_category || kb?.industry,
      product_description: config?.product_description,
      legal_entity: kb?.legal_entity,
      founding_year: kb?.founding_year,
      founder: kb?.founder,
      canonical_definition: kb?.canonical_definition,
      knowledge_version: kb?.version,
    },
    products: kb?.products ?? [],
    certifications: kb?.certifications ?? [],
    awards: kb?.awards ?? [],
    metrics: kb?.metrics ?? [],
    group_companies: kb?.group_companies ?? [],
    guard_rules: kb?.guard_rules ?? [],
    approved_sources: kb?.press ?? [],
    competitors: (config?.competitors ?? []).map((row) => row.name),
    // 팩트북(고객 확인 사실 정본) — 확정본만 사실로 병합, 금지 표현은 항상.
    factbook: factbook.payload
      ? {
          status: "confirmed",
          naming: factbook.payload.naming,
          products: factbook.payload.products,
          certifications: factbook.payload.certifications,
          claims: factbook.payload.claims,
          restrictions: factbook.payload.restrictions,
          notes: factbook.payload.notes,
        }
      : {
          status: "unconfirmed_or_missing",
          restrictions: factbook.restrictions,
        },
  };
  const context = JSON.stringify(publishableKnowledge, null, 2);
  if (Buffer.byteLength(context, "utf8") > MAX_KNOWLEDGE_CONTEXT_BYTES) {
    throw new ContentKnowledgeInvalidError();
  }

  const brandTerms = Array.from(
    new Set(
      [
        brandName,
        config?.brand_name_en ?? "",
        ...(config?.brand_keywords ?? []),
        ...(kb?.brand_name_aliases ?? []),
        ...(kb?.products ?? []).flatMap((row) => [row.name, row.name_en ?? ""]),
      ]
        .map((term) => term.trim())
        .filter((term) => term.length >= 2),
    ),
  );

  return {
    brandName,
    context,
    allowedExternalUrls,
    officialUrl,
    hash: sha256(JSON.stringify({ context, allowedExternalUrls })),
    factbookConfirmed: factbook.confirmed,
    restrictions: factbook.restrictions,
    brandTerms,
    factReferenceText: [context, ...factbook.referenceEntries].join("\n"),
  };
}
