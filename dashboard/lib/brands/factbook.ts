import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  EMPTY_FACTBOOK_PAYLOAD,
  FactbookPayloadSchema,
  type FactbookPayload,
  type FactbookView,
} from "./factbook-contracts";

export * from "./factbook-contracts";

const FACTBOOK_COLUMNS =
  "brand_slug, payload, version, updated_at, confirmed_version, confirmed_at";

type SupabaseError = { code?: string; message?: string };

function isMissingFactbookTable(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42P01" ||
    candidate?.code === "PGRST204" ||
    candidate?.code === "PGRST205" ||
    (message.includes("brand_factbooks") &&
      (message.includes("does not exist") || message.includes("schema cache")))
  );
}

export class FactbookStorageUnavailableError extends Error {
  readonly code = "factbook_storage_unavailable";

  constructor(cause?: unknown) {
    super("factbook storage is unavailable", { cause });
    this.name = "FactbookStorageUnavailableError";
  }
}

export class FactbookVersionConflictError extends Error {
  readonly code = "factbook_version_conflict";

  constructor() {
    super("factbook changed since it was loaded");
    this.name = "FactbookVersionConflictError";
  }
}

export interface FactbookState {
  availability: boolean;
  factbook: FactbookView;
}

const EMPTY_VIEW: FactbookView = {
  payload: EMPTY_FACTBOOK_PAYLOAD,
  version: 1,
  updated_at: null,
  confirmed_version: null,
  confirmed_at: null,
};

function toView(row: Record<string, unknown> | null): FactbookView {
  if (!row) return EMPTY_VIEW;
  const parsed = FactbookPayloadSchema.safeParse(row.payload ?? {});
  return {
    payload: parsed.success ? parsed.data : EMPTY_FACTBOOK_PAYLOAD,
    version: Number(row.version ?? 1),
    updated_at: row.updated_at ? String(row.updated_at) : null,
    confirmed_version:
      row.confirmed_version == null ? null : Number(row.confirmed_version),
    confirmed_at: row.confirmed_at ? String(row.confirmed_at) : null,
  };
}

/** 마이그레이션 미적용은 availability=false — 페이지는 준비 중 상태를 그린다. */
export async function loadFactbook(brand: string): Promise<FactbookState> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  if (!supabaseEnabled()) return { availability: false, factbook: EMPTY_VIEW };

  const { data, error } = await getServiceClient()
    .from("brand_factbooks")
    .select(FACTBOOK_COLUMNS)
    .eq("brand_slug", brand)
    .maybeSingle();

  if (error) {
    if (isMissingFactbookTable(error)) {
      return { availability: false, factbook: EMPTY_VIEW };
    }
    throw new FactbookStorageUnavailableError(error);
  }
  return { availability: true, factbook: toView(data) };
}

/**
 * 내용 저장 — 버전 낙관 잠금. 내용이 바뀌면 version 이 올라가고, 기존 확인은
 * (confirmed_version < version) 재확인 필요 상태가 된다.
 */
export async function saveFactbook(
  brand: string,
  actorId: string,
  payload: FactbookPayload,
  expectedVersion: number,
): Promise<FactbookView> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  if (!supabaseEnabled()) throw new FactbookStorageUnavailableError();
  const safePayload = FactbookPayloadSchema.parse(payload);
  const client = getServiceClient();

  const { data: existing, error: readError } = await client
    .from("brand_factbooks")
    .select("version")
    .eq("brand_slug", brand)
    .maybeSingle();
  if (readError) {
    if (isMissingFactbookTable(readError)) {
      throw new FactbookStorageUnavailableError(readError);
    }
    throw new FactbookStorageUnavailableError(readError);
  }

  if (!existing) {
    if (expectedVersion !== 1) throw new FactbookVersionConflictError();
    const { data, error } = await client
      .from("brand_factbooks")
      .insert({
        brand_slug: brand,
        payload: safePayload,
        version: 1,
        updated_by: actorId,
      })
      .select(FACTBOOK_COLUMNS)
      .single();
    if (error) throw new FactbookStorageUnavailableError(error);
    return toView(data);
  }

  if (Number(existing.version) !== expectedVersion) {
    throw new FactbookVersionConflictError();
  }
  const { data, error } = await client
    .from("brand_factbooks")
    .update({
      payload: safePayload,
      version: expectedVersion + 1,
      updated_by: actorId,
      updated_at: new Date().toISOString(),
    })
    .eq("brand_slug", brand)
    .eq("version", expectedVersion)
    .select(FACTBOOK_COLUMNS)
    .maybeSingle();
  if (error) throw new FactbookStorageUnavailableError(error);
  if (!data) throw new FactbookVersionConflictError();
  return toView(data);
}

/**
 * 검수에서 확인된 사실(주로 수치)을 섹션에 추가한다 — "확인 수치의 팩트북
 * 승격" 경로. 동시 편집과의 충돌은 최신본 재로드로 1회 재시도하고,
 * 이미 같은 내용이 있으면 그대로 성공 처리한다. 저장 후에는 재확인 필요
 * 상태가 되므로(버전 증가) 고객 확인 흐름은 기존과 동일하다.
 */
export async function appendFactbookEntry(
  brand: string,
  actorId: string,
  section: keyof FactbookPayload,
  entry: string,
): Promise<{ factbook: FactbookView; added: boolean }> {
  const text = entry.trim();
  if (!text) throw new Error("empty factbook entry");
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await loadFactbook(brand);
    if (!state.availability) throw new FactbookStorageUnavailableError();
    const current = state.factbook;
    if (current.payload[section].includes(text)) {
      return { factbook: current, added: false };
    }
    const payload: FactbookPayload = {
      ...current.payload,
      [section]: [...current.payload[section], text],
    };
    try {
      return {
        factbook: await saveFactbook(brand, actorId, payload, current.version),
        added: true,
      };
    } catch (error) {
      if (error instanceof FactbookVersionConflictError && attempt === 0) {
        continue;
      }
      throw error;
    }
  }
  throw new FactbookVersionConflictError();
}

/** 현재 버전에 대한 확인 도장 — 누가 언제 확인했는지 기록한다. */
export async function confirmFactbook(
  brand: string,
  actorId: string,
  version: number,
): Promise<FactbookView> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  if (!supabaseEnabled()) throw new FactbookStorageUnavailableError();

  const { data, error } = await getServiceClient()
    .from("brand_factbooks")
    .update({
      confirmed_version: version,
      confirmed_by: actorId,
      confirmed_at: new Date().toISOString(),
    })
    .eq("brand_slug", brand)
    .eq("version", version)
    .select(FACTBOOK_COLUMNS)
    .maybeSingle();

  if (error) {
    if (isMissingFactbookTable(error)) {
      throw new FactbookStorageUnavailableError(error);
    }
    throw new FactbookStorageUnavailableError(error);
  }
  if (!data) throw new FactbookVersionConflictError();
  return toView(data);
}
