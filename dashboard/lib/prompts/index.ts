import path from "node:path";
import fs from "node:fs/promises";
import Papa from "papaparse";
import { brandsRoots, isValidSlug } from "../paths";
import { supabaseEnabled, getServiceClient } from "../supabase";
import { artifactFileExists, readArtifactText } from "../runs/artifacts";
import { atomicWriteFile, withFileLock } from "../atomic-file";
import { langFromPromptId } from "../engines";
import {
  filePromptId,
  PromptCreateFieldsSchema,
  PromptPatchSchema,
  scopePromptMutationQuery,
  type PromptCreateFields,
  type PromptPatch,
} from "./contracts";

export interface PromptItem {
  id?: number;
  brand_slug: string;
  prompt_id: string;
  category_code: string;
  category: string;
  subcategory: string;
  prompt_text: string;
  // [v9] 비-ko 질문의 한국어 뜻(표시·검수용). audit 은 prompt_text 원어. 0023 미적용 DB 에서는 undefined.
  prompt_text_ko?: string;
  target_competitor: string;
  persona: string;
  change_note: string;
  intent_id: string;
  intent_source: string;
  source_volume: number | null;
  is_longtail: boolean;
  lang: string;
  // 02 가 붙인 가치 축 id. 축 성적표의 근거. 손으로 추가한 질문은 비어 있다.
  value_axis?: string;
  active: boolean;
  created_at?: string;
  updated_at?: string;
}

const PROMPT_INTENT_CSV_COLUMNS = [
  "intent_id",
  "intent_source",
  "source_volume",
  "is_longtail",
  "lang",
] as const;

const DEFAULT_PROMPT_CSV_COLUMNS = [
  "prompt_id",
  "category_code",
  "category",
  "subcategory",
  "prompt_text",
  "prompt_text_ko",
  "target_competitor",
  "persona",
  "formulation",
  "intent_id",
  "intent_source",
  "source_volume",
  "is_longtail",
  "lang",
  "value_axis",
  "raw_text",
  "funnel_stage",
  "value_score",
  "emotion_tags",
];

const PROMPT_CATEGORY_LABELS: Record<string, string> = {
  NEUTRAL: "중립",
  H2H: "직접 비교",
  COMP_ONLY: "경쟁사 대안",
  BRAND_ONLY: "브랜드 지명",
  REASSURANCE: "브랜드 구매 확신",
};

function isMissingTable(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  const msg = String(e?.message ?? "").toLowerCase();
  return (
    e?.code === "42P01" ||
    e?.code === "PGRST205" ||
    (msg.includes("prompts") && (msg.includes("does not exist") || msg.includes("schema cache")))
  );
}

function parseCsvHeader(csvContent: string | null): string[] {
  if (!csvContent) return [];
  const parsed = Papa.parse<string[]>(csvContent, {
    preview: 1,
    skipEmptyLines: true,
  });
  const row = parsed.data?.[0];
  if (!Array.isArray(row)) return [];
  return row.map((col) => String(col ?? "").trim()).filter(Boolean);
}

// 정본: lib/engines.ts LANGS — -ES 등 등록된 모든 언어 접미사를 인식한다.
function promptLang(promptId: string): string {
  return langFromPromptId(promptId);
}

function promptCsvColumns(existingHeader: string[]): string[] {
  const columns = existingHeader.length ? [...existingHeader] : [...DEFAULT_PROMPT_CSV_COLUMNS];
  for (const column of PROMPT_INTENT_CSV_COLUMNS) {
    if (!columns.includes(column)) columns.push(column);
  }
  return columns;
}

function parseSourceVolume(value: unknown): number | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseLongtail(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return ["1", "t", "true", "y", "yes"].includes(String(value ?? "").trim().toLowerCase());
}

function promptCsvValue(prompt: PromptItem, column: string): string {
  const row = prompt as unknown as Record<string, unknown>;
  switch (column) {
    case "prompt_id":
    case "category_code":
    case "subcategory":
    case "prompt_text":
    case "prompt_text_ko":
    case "target_competitor":
    case "persona":
    case "change_note":
      return String(row[column] ?? "");
    case "category":
      return String(row.category || PROMPT_CATEGORY_LABELS[prompt.category_code] || "");
    case "intent_id":
    case "intent_source":
      return String(row[column] ?? "");
    case "source_volume":
      return prompt.source_volume === null || prompt.source_volume === undefined
        ? ""
        : String(prompt.source_volume);
    case "is_longtail":
      return prompt.is_longtail ? "T" : "F";
    case "lang":
      return String(row[column] ?? promptLang(prompt.prompt_id));
    default:
      return String(row[column] ?? "");
  }
}

// ── 파일 경로 / 읽기 ───────────────────────────────────────────────────────

async function promptsCsvPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "prompts.csv");
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next root
    }
  }
  const remote = path.posix.join("brands", slug, "prompts.csv");
  if (await artifactFileExists(remote)) return remote;
  return null;
}

async function readPromptsAtPath(
  p: string,
  brand: string,
  strict = false,
): Promise<PromptItem[]> {
  try {
    const csvContent = await readArtifactText(p);
    if (!csvContent) {
      if (strict) throw new Error("prompts.csv is empty or unreadable");
      return [];
    }
    const parsed = Papa.parse(csvContent, { header: true, skipEmptyLines: true });
    if (strict && parsed.errors.length > 0) {
      throw new Error(`invalid prompts.csv: ${parsed.errors[0].message}`);
    }
    const prompts = (parsed.data as Array<Record<string, unknown>>).map((row) => {
      const promptId = String(row.prompt_id || "").trim();
      return {
        brand_slug: brand,
        prompt_id: promptId,
        category_code: String(row.category_code || "").trim(),
        category: String(row.category || "").trim(),
        subcategory: String(row.subcategory || "").trim(),
        prompt_text: String(row.prompt_text || "").trim(),
        prompt_text_ko: String(row.prompt_text_ko || "").trim(),
        target_competitor: String(row.target_competitor || "").trim(),
        persona: String(row.persona || "").trim(),
        change_note: String(row.change_note || "").trim(),
        intent_id: String(row.intent_id || "").trim(),
        intent_source: String(row.intent_source || "").trim(),
        source_volume: parseSourceVolume(row.source_volume),
        is_longtail: parseLongtail(row.is_longtail),
        lang: String(row.lang || promptLang(promptId)).trim(),
        value_axis: String(row.value_axis || "").trim(),
        active: true,
      };
    });
    if (strict) {
      const ids = prompts.map((prompt) => prompt.prompt_id);
      if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
        throw new Error("prompts.csv has missing or duplicate prompt_id values");
      }
    }
    return prompts;
  } catch (err) {
    if (strict) throw err;
    console.error("[prompts] CSV 읽기 실패:", err);
    return [];
  }
}

export async function readPromptsFromFile(brand: string): Promise<PromptItem[]> {
  const p = await promptsCsvPath(brand);
  return p ? readPromptsAtPath(p, brand) : [];
}

export const PROMPT_DB_COLUMNS_BASE =
  "id,brand_slug,prompt_id,category_code,category,subcategory,prompt_text,target_competitor,persona,change_note,intent_id,intent_source,source_volume,is_longtail,lang,value_axis,active,created_at,updated_at";

/** prompts.csv 한 행 → prompts 테이블 upsert 행 (prompts-sync --import). */
export function promptUpsertRow(
  brand: string,
  pr: PromptItem,
  withKo: boolean,
): Record<string, unknown> {
  return {
    brand_slug: brand,
    prompt_id: pr.prompt_id,
    category_code: pr.category_code,
    category: pr.category,
    subcategory: pr.subcategory,
    prompt_text: pr.prompt_text,
    ...(withKo ? { prompt_text_ko: pr.prompt_text_ko ?? "" } : {}),
    target_competitor: pr.target_competitor,
    persona: pr.persona,
    change_note: pr.change_note,
    intent_id: pr.intent_id,
    intent_source: pr.intent_source,
    source_volume: pr.source_volume,
    is_longtail: pr.is_longtail,
    lang: pr.lang,
    value_axis: pr.value_axis ?? "",
    active: true,
  };
}

// 0023(prompt_text_ko) 적용 여부 — 미적용 DB 에서도 읽기·쓰기가 깨지지 않게 1회 프로브 후 캐시.
let promptTextKoSupportedCache: boolean | null = null;
export async function promptTextKoSupported(): Promise<boolean> {
  if (promptTextKoSupportedCache !== null) return promptTextKoSupportedCache;
  const { error } = await getServiceClient().from("prompts").select("prompt_text_ko").limit(1);
  promptTextKoSupportedCache = !error;
  if (error) console.warn("[prompts] prompts.prompt_text_ko 없음 — 0023_prompt_text_ko.sql 적용 전까지 한국어 뜻은 파일에만 보관");
  return promptTextKoSupportedCache;
}

// DB 가 prompt_text_ko 를 모르면 payload 에서 떼어낸다(insert/update 가 unknown column 으로 실패하지 않게).
async function stripUnsupportedPromptFields<T extends Record<string, unknown>>(payload: T): Promise<T> {
  if ("prompt_text_ko" in payload && !(await promptTextKoSupported())) {
    const { prompt_text_ko: _omit, ...rest } = payload;
    return rest as T;
  }
  return payload;
}

async function readPromptsFromSupabase(brand: string): Promise<PromptItem[]> {
  const withKo = await promptTextKoSupported();
  const { data, error } = await getServiceClient()
    .from("prompts")
    .select(withKo ? `${PROMPT_DB_COLUMNS_BASE},prompt_text_ko` : PROMPT_DB_COLUMNS_BASE)
    .eq("brand_slug", brand)
    .order("prompt_id", { ascending: true });
  if (error) throw error;
  // select 문자열이 런타임 분기라 supabase-js 의 리터럴 파서를 못 타므로 unknown 경유 캐스트.
  return (data ?? []) as unknown as PromptItem[];
}

// Supabase 또는 파일에서 모든 프롬프트 가져오기 (비활성 프롬프트도 관리용으로 포함)
export async function getPrompts(brand: string): Promise<PromptItem[]> {
  if (!isValidSlug(brand)) return [];
  if (supabaseEnabled()) {
    try {
      return await readPromptsFromSupabase(brand);
    } catch (e) {
      console.warn("[prompts] Supabase 읽기 실패, 파일 폴백:", e);
    }
  }
  return readPromptsFromFile(brand);
}

// ── 쓰기 ───────────────────────────────────────────────────────────────────

async function writePromptsAtPath(p: string, prompts: PromptItem[]): Promise<void> {
  const existingHeader = parseCsvHeader(await readArtifactText(p));
  const columns = promptCsvColumns(existingHeader);
  // 파일 저장 시에는 active = true 인 것만 저장해 파이썬 엔진이 그대로 실행하도록 설계
  const activePrompts = prompts.filter((pr) => pr.active);
  const rows = activePrompts.map((pr) =>
    Object.fromEntries(columns.map((col) => [col, promptCsvValue(pr, col)])),
  );
  // Keep one newline convention. Papa's default CRLF plus an appended LF can
  // make the final quoted field parse back as `value"\n`.
  const csv = Papa.unparse(rows, { columns, quotes: true, newline: "\n" });
  await atomicWriteFile(p, `${csv}\n`);
}

async function writePromptsToFile(slug: string, prompts: PromptItem[]): Promise<void> {
  const p = await promptsCsvPath(slug);
  if (!p) throw new Error("prompts.csv not found to write");
  if (!path.isAbsolute(p)) throw new Error("remote prompt artifacts are read-only; use the DB backend");
  await withFileLock(p, () => writePromptsAtPath(p, prompts));
}

async function mutatePromptsFile<T>(
  brand: string,
  mutate: (prompts: PromptItem[]) => T,
): Promise<T> {
  const p = await promptsCsvPath(brand);
  if (!p) throw new Error("prompts.csv not found to write");
  if (!path.isAbsolute(p)) throw new Error("remote prompt artifacts are read-only; use the DB backend");
  return withFileLock(p, async () => {
    const current = await readPromptsAtPath(p, brand, true);
    const result = mutate(current);
    await writePromptsAtPath(p, current);
    return result;
  });
}

export async function addPrompt(brand: string, item: PromptCreateFields): Promise<PromptItem> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const safeItem = PromptCreateFieldsSchema.parse(item);
  const nextItem: PromptItem = {
    ...safeItem,
    brand_slug: brand,
    intent_id: "",
    intent_source: "",
    source_volume: null,
    is_longtail: false,
    lang: promptLang(safeItem.prompt_id),
    active: true,
  };

  if (supabaseEnabled()) {
    const { data, error } = await getServiceClient()
      .from("prompts")
      .insert(await stripUnsupportedPromptFields(nextItem as unknown as Record<string, unknown>))
      .select("*")
      .single();
    if (error) {
      if (isMissingTable(error)) {
        console.warn("[prompts] prompts 테이블 없음, 파일 폴백:", error);
      } else {
        throw error;
      }
    } else if (data) {
      return data as PromptItem;
    }
  }

  // 파일 폴백
  return mutatePromptsFile(brand, (current) => {
    if (current.some((prompt) => prompt.prompt_id === nextItem.prompt_id)) {
      throw new Error("Prompt already exists");
    }
    current.push(nextItem);
    return nextItem;
  });
}

export async function updatePrompt(
  brand: string,
  idOrPromptId: string | number,
  patch: PromptPatch,
): Promise<PromptItem> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const safePatch = PromptPatchSchema.parse(patch);

  if (supabaseEnabled()) {
    const query = scopePromptMutationQuery(
      getServiceClient().from("prompts").update(await stripUnsupportedPromptFields(safePatch as Record<string, unknown>)),
      brand,
      idOrPromptId,
    );
    const { data, error } = await query.select("*").single();
    if (error) {
      if (isMissingTable(error)) {
        console.warn("[prompts] prompts 테이블 없음, 파일 폴백:", error);
      } else {
        throw error;
      }
    } else if (data) {
      return data as PromptItem;
    }
  }

  // 파일 폴백
  const promptId = filePromptId(idOrPromptId);
  return mutatePromptsFile(brand, (current) => {
    const idx = current.findIndex((pr) => pr.prompt_id === promptId);
    if (idx === -1) throw new Error("Prompt not found to update");
    current[idx] = { ...current[idx], ...safePatch };
    return current[idx];
  });
}

export async function deletePrompt(brand: string, idOrPromptId: string | number): Promise<void> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");

  if (supabaseEnabled()) {
    const query = scopePromptMutationQuery(
      getServiceClient().from("prompts").delete(),
      brand,
      idOrPromptId,
    );
    const { error } = await query;
    if (error) {
      if (isMissingTable(error)) {
        console.warn("[prompts] prompts 테이블 없음, 파일 폴백:", error);
      } else {
        throw error;
      }
    } else {
      return;
    }
  }

  // 파일 폴백
  const promptId = filePromptId(idOrPromptId);
  await mutatePromptsFile(brand, (current) => {
    const index = current.findIndex((pr) => pr.prompt_id === promptId);
    if (index >= 0) current.splice(index, 1);
  });
}

// Supabase → prompts.csv 파일로 동적 동기화
export async function exportPromptsToConfig(brand: string): Promise<number> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const dbMode = supabaseEnabled();
  const prompts = dbMode
    ? await readPromptsFromSupabase(brand)
    : await readPromptsFromFile(brand);
  if (!dbMode) return prompts.filter((prompt) => prompt.active).length;
  if (supabaseEnabled() && prompts.length === 0) {
    console.warn(`[prompts] ${brand}: Supabase prompts 0행 - prompts.csv 덮어쓰기 스킵`);
    return 0;
  }
  await writePromptsToFile(brand, prompts);
  // active = true 인 것만 실제 파일에 써서 내보냄
  return prompts.filter((pr) => pr.active).length;
}
