import type { SupabaseClient } from "@supabase/supabase-js";
import {
  ContentPublicationAttemptSchema,
  ContentPublicationTargetSchema,
  type ContentExecutionCapabilities,
  type ContentPublicationAttempt,
  type ContentPublicationTarget,
} from "./execution-contracts";
import { contentGenerationAvailable, contentGenerationModel } from "./generation";
import {
  ContentStorageUnavailableError,
  ContentWriteError,
} from ".";
import { ContentActorIdSchema } from "./contracts";
import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";

type SupabaseError = { code?: string; message?: string };

function isMissingExecutionTable(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42P01" ||
    candidate?.code === "PGRST204" ||
    candidate?.code === "PGRST205" ||
    (message.includes("content_") &&
      (message.includes("does not exist") || message.includes("schema cache")))
  );
}

function requireBrand(brand: string): void {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
}

function credentialAvailable(reference: string | null): boolean {
  if (!reference || !/^[A-Z][A-Z0-9_]{2,100}$/.test(reference)) return false;
  return Boolean(process.env[reference]);
}

function credentialReferenceAllowed(
  target: ContentPublicationTarget,
): boolean {
  return (
    target.provider === "github_mdx" &&
    target.publish_mode === "pull_request" &&
    target.credential_ref === "GITHUB_TOKEN"
  );
}

export class ContentExecutionBusyError extends Error {
  readonly code = "content_execution_busy";

  constructor() {
    super("another content execution is already running");
    this.name = "ContentExecutionBusyError";
  }
}

export class ContentPublicationNotReadyError extends Error {
  readonly code = "content_publication_not_ready";

  constructor() {
    super("content publication target is not ready");
    this.name = "ContentPublicationNotReadyError";
  }
}

export async function listContentPublicationTargets(
  brand: string,
): Promise<ContentPublicationTarget[]> {
  requireBrand(brand);
  if (!supabaseEnabled()) return [];
  const { data, error } = await getServiceClient()
    .from("content_publication_targets")
    .select(
      [
        "id",
        "brand_slug",
        "provider",
        "display_name",
        "enabled",
        "connection_status",
        "publish_mode",
        "public_base_url",
        "config_json",
        "credential_ref",
        "verified_at",
      ].join(","),
    )
    .eq("brand_slug", brand)
    .order("created_at", { ascending: true });

  if (error) {
    if (isMissingExecutionTable(error)) {
      throw new ContentStorageUnavailableError(error);
    }
    throw new ContentStorageUnavailableError(error);
  }
  return (data ?? []).flatMap((row) => {
    const parsed = ContentPublicationTargetSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

export async function getContentExecutionCapabilities(
  brand: string,
): Promise<ContentExecutionCapabilities> {
  const [targets, attempts] = await Promise.all([
    listContentPublicationTargets(brand),
    listContentPublicationAttempts(brand),
  ]);
  return {
    ai_generation: {
      available: contentGenerationAvailable(),
      model: contentGenerationAvailable() ? contentGenerationModel() : null,
      unavailable_reason: contentGenerationAvailable()
        ? null
        : "provider_not_configured",
    },
    publication_targets: targets.map((target) => ({
      id: target.id,
      provider: target.provider,
      display_name: target.display_name,
      credential_configured:
        credentialReferenceAllowed(target) &&
        credentialAvailable(target.credential_ref),
      ready:
        credentialReferenceAllowed(target) &&
        target.enabled &&
        target.connection_status === "verified" &&
        credentialAvailable(target.credential_ref),
      connection_status: target.connection_status,
      publish_mode: target.publish_mode,
    })),
    publication_attempts: attempts.map((attempt) => ({
      id: attempt.id,
      content_item_id: attempt.content_item_id,
      target_id: attempt.target_id,
      content_version: attempt.content_version,
      status: attempt.status,
      remote_url: attempt.remote_url,
      proposed_public_url: attempt.proposed_public_url,
      started_at: attempt.started_at,
    })),
  };
}

export async function getPublicationTargetForVerification(
  brand: string,
  targetId: string,
): Promise<{ target: ContentPublicationTarget; credential: string }> {
  requireBrand(brand);
  const targets = await listContentPublicationTargets(brand);
  const target = targets.find((row) => row.id === targetId);
  if (
    !target ||
    !credentialReferenceAllowed(target) ||
    !target.credential_ref ||
    !credentialAvailable(target.credential_ref)
  ) {
    throw new ContentPublicationNotReadyError();
  }
  return {
    target,
    credential: process.env[target.credential_ref] as string,
  };
}

export async function setPublicationTargetVerification(args: {
  brand: string;
  targetId: string;
  actorId: string;
  verified: boolean;
}): Promise<void> {
  requireBrand(args.brand);
  if (!supabaseEnabled()) throw new ContentStorageUnavailableError();
  const actor = ContentActorIdSchema.parse(args.actorId);
  const { data, error } = await getServiceClient()
    .from("content_publication_targets")
    .update({
      enabled: args.verified,
      connection_status: args.verified ? "verified" : "error",
      verified_at: args.verified ? new Date().toISOString() : null,
      verified_by: actor,
    })
    .eq("brand_slug", args.brand)
    .eq("id", args.targetId)
    .select("id")
    .maybeSingle();
  if (error) {
    if (isMissingExecutionTable(error)) {
      throw new ContentStorageUnavailableError(error);
    }
    throw new ContentWriteError(error);
  }
  if (!data) throw new ContentPublicationNotReadyError();
}

export async function getReadyPublicationTarget(
  brand: string,
  targetId: string,
): Promise<{ target: ContentPublicationTarget; credential: string }> {
  requireBrand(brand);
  const targets = await listContentPublicationTargets(brand);
  const target = targets.find((row) => row.id === targetId);
  if (
    !target ||
    !target.enabled ||
    target.connection_status !== "verified" ||
    !credentialReferenceAllowed(target) ||
    !target.credential_ref ||
    !credentialAvailable(target.credential_ref)
  ) {
    throw new ContentPublicationNotReadyError();
  }
  return {
    target,
    credential: process.env[target.credential_ref] as string,
  };
}

export async function beginContentGenerationRun(args: {
  brand: string;
  itemId: string;
  requestVersion: number;
  actorId: string;
  operation: "generate" | "revise";
  model: string;
  promptVersion: string;
  promptHash: string;
  knowledgeHash: string;
}): Promise<string> {
  requireBrand(args.brand);
  if (!supabaseEnabled()) throw new ContentStorageUnavailableError();
  const actor = ContentActorIdSchema.parse(args.actorId);
  const client = getServiceClient();
  const staleBefore = new Date(Date.now() - 10 * 60_000).toISOString();
  await client
    .from("content_generation_runs")
    .update({
      status: "failed",
      error_code: "execution_timeout",
      completed_at: new Date().toISOString(),
    })
    .eq("brand_slug", args.brand)
    .eq("content_item_id", args.itemId)
    .eq("status", "running")
    .lt("started_at", staleBefore);

  const { data, error } = await client
    .from("content_generation_runs")
    .insert({
      brand_slug: args.brand,
      content_item_id: args.itemId,
      request_version: args.requestVersion,
      operation: args.operation,
      status: "running",
      provider: "anthropic",
      model: args.model,
      prompt_version: args.promptVersion,
      prompt_sha256: args.promptHash,
      knowledge_sha256: args.knowledgeHash,
      requested_by: actor,
    })
    .select("id")
    .single();

  if (error) {
    if (isMissingExecutionTable(error)) {
      throw new ContentStorageUnavailableError(error);
    }
    if ((error as SupabaseError).code === "23505") {
      throw new ContentExecutionBusyError();
    }
    throw new ContentWriteError(error);
  }
  if (!data?.id) throw new ContentWriteError();
  return String(data.id);
}

/**
 * 강제 종료된 배치가 남긴 running 행을 닫는다. 브랜드 잠금을 쥔 일꾼만 부른다.
 * 안 닫으면 10분 동안 같은 글의 재시도가 "이미 실행 중"으로 막힌다.
 */
export async function closeRunningGenerationRuns(
  brand: string,
  itemId: string,
): Promise<void> {
  requireBrand(brand);
  if (!supabaseEnabled()) throw new ContentStorageUnavailableError();
  const { error } = await getServiceClient()
    .from("content_generation_runs")
    .update({
      status: "failed",
      error_code: "execution_timeout",
      completed_at: new Date().toISOString(),
    })
    .eq("brand_slug", brand)
    .eq("content_item_id", itemId)
    .eq("status", "running");
  if (error) throw new ContentWriteError(error);
}

async function finishContentGenerationRun(
  brand: string,
  runId: string,
  patch: Record<string, unknown>,
  client: Pick<SupabaseClient, "from"> = getServiceClient(),
): Promise<void> {
  const { data, error } = await client
    .from("content_generation_runs")
    .update({
      ...patch,
      completed_at: new Date().toISOString(),
    })
    .eq("brand_slug", brand)
    .eq("id", runId)
    .eq("status", "running")
    .select("id")
    .maybeSingle();
  if (error) {
    if (isMissingExecutionTable(error)) {
      throw new ContentStorageUnavailableError(error);
    }
    throw new ContentWriteError(error);
  }
  if (!data) throw new ContentWriteError();
}

export async function failContentGenerationRun(args: {
  brand: string;
  runId: string;
  errorCode: string;
  stale?: boolean;
  /** 실패 원인 스냅샷(qa_json, 0020). 컬럼이 없으면 빼고 실패만 기록한다. */
  diagnostics?: unknown;
  /** 실패 전까지 쓴 생성 토큰·비용. */
  usage?: { input_tokens: number; output_tokens: number; cost_usd: number | null } | null;
  client?: Pick<SupabaseClient, "from">;
}): Promise<void> {
  const client = args.client ?? getServiceClient();
  const base = {
    status: args.stale ? "stale" : "failed",
    error_code: args.errorCode.slice(0, 200),
    ...(args.usage
      ? {
          input_tokens: args.usage.input_tokens,
          output_tokens: args.usage.output_tokens,
          ...(args.usage.cost_usd == null ? {} : { cost_usd: args.usage.cost_usd }),
        }
      : {}),
  };
  if (args.diagnostics == null) {
    await finishContentGenerationRun(args.brand, args.runId, base, client);
    return;
  }
  try {
    await finishContentGenerationRun(args.brand, args.runId, { ...base, qa_json: args.diagnostics }, client);
  } catch (error) {
    // 0020 미적용이면 원인 스냅샷만 빠지고 실패는 기록한다.
    const known = error instanceof ContentWriteError || error instanceof ContentStorageUnavailableError;
    if (!known || !isMissingPlanColumns((error as Error).cause)) throw error;
    await finishContentGenerationRun(args.brand, args.runId, base, client);
  }
}

function isMissingPlanColumns(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42703" ||
    candidate?.code === "PGRST204" ||
    message.includes("plan_json") ||
    message.includes("qa_json")
  );
}

/**
 * 실행 원장에 계획·QA 스냅샷을 붙인다 (0020). 본문 저장이 이미 끝난 뒤의
 * best-effort 기록이므로, 마이그레이션 미적용·일시 오류는 로그만 남긴다.
 */
export async function recordContentGenerationArtifacts(args: {
  brand: string;
  runId: string;
  plan: unknown | null;
  qa: unknown | null;
}): Promise<void> {
  if (args.plan == null && args.qa == null) return;
  if (!supabaseEnabled()) return;
  const { error } = await getServiceClient()
    .from("content_generation_runs")
    .update({
      ...(args.plan == null ? {} : { plan_json: args.plan }),
      ...(args.qa == null ? {} : { qa_json: args.qa }),
    })
    .eq("brand_slug", args.brand)
    .eq("id", args.runId);
  if (error && !isMissingPlanColumns(error) && !isMissingExecutionTable(error)) {
    console.error("[content-execution] plan/qa record failed", {
      brand: args.brand,
      runId: args.runId,
      error,
    });
  }
}

export interface StoredGenerationPlan {
  runId: string;
  startedAt: string;
  plan: unknown;
  qa: unknown | null;
}

/**
 * 아이템별 최신 성공 run 의 계획·QA 스냅샷 (제작 근거 화면용).
 * 0020 미적용이거나 테이블이 없으면 빈 맵으로 강등된다.
 */
export async function loadLatestGenerationPlans(
  brand: string,
  itemIds: readonly string[],
): Promise<Map<string, StoredGenerationPlan>> {
  const result = new Map<string, StoredGenerationPlan>();
  if (!isValidSlug(brand) || itemIds.length === 0 || !supabaseEnabled()) {
    return result;
  }
  const { data, error } = await getServiceClient()
    .from("content_generation_runs")
    .select("id, content_item_id, plan_json, qa_json, started_at")
    .eq("brand_slug", brand)
    .eq("status", "succeeded")
    .not("plan_json", "is", null)
    .in("content_item_id", itemIds as string[])
    .order("started_at", { ascending: false })
    .limit(200);
  if (error) {
    if (isMissingPlanColumns(error) || isMissingExecutionTable(error)) {
      return result;
    }
    throw new ContentStorageUnavailableError(error);
  }
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const itemId = String(row.content_item_id ?? "");
    if (!itemId || result.has(itemId)) continue;
    result.set(itemId, {
      runId: String(row.id ?? ""),
      startedAt: String(row.started_at ?? ""),
      plan: row.plan_json,
      qa: row.qa_json ?? null,
    });
  }
  return result;
}

const PUBLICATION_ATTEMPT_COLUMNS = [
  "id",
  "brand_slug",
  "content_item_id",
  "target_id",
  "content_version",
  "idempotency_key",
  "status",
  "remote_id",
  "remote_url",
  "commit_sha",
  "content_sha256",
  "proposed_public_url",
  "error_code",
  "requested_by",
  "started_at",
  "completed_at",
].join(",");

function parsePublicationAttempt(value: unknown): ContentPublicationAttempt {
  return ContentPublicationAttemptSchema.parse(value);
}

async function listContentPublicationAttempts(
  brand: string,
): Promise<ContentPublicationAttempt[]> {
  requireBrand(brand);
  if (!supabaseEnabled()) return [];
  const { data, error } = await getServiceClient()
    .from("content_publication_attempts")
    .select(PUBLICATION_ATTEMPT_COLUMNS)
    .eq("brand_slug", brand)
    .order("started_at", { ascending: false })
    .limit(100);
  if (error) {
    if (isMissingExecutionTable(error)) {
      throw new ContentStorageUnavailableError(error);
    }
    throw new ContentStorageUnavailableError(error);
  }
  return (data ?? []).map(parsePublicationAttempt);
}

export async function beginContentPublicationAttempt(args: {
  brand: string;
  itemId: string;
  targetId: string;
  contentVersion: number;
  idempotencyKey: string;
  contentHash: string;
  actorId: string;
}): Promise<{ attempt: ContentPublicationAttempt; created: boolean }> {
  requireBrand(args.brand);
  if (!supabaseEnabled()) throw new ContentStorageUnavailableError();
  const actor = ContentActorIdSchema.parse(args.actorId);
  const client = getServiceClient();
  const staleBefore = new Date(Date.now() - 10 * 60_000).toISOString();
  await client
    .from("content_publication_attempts")
    .update({
      status: "failed",
      error_code: "execution_timeout",
      completed_at: new Date().toISOString(),
    })
    .eq("brand_slug", args.brand)
    .eq("content_item_id", args.itemId)
    .eq("status", "running")
    .lt("started_at", staleBefore);

  const { data, error } = await client
    .from("content_publication_attempts")
    .insert({
      brand_slug: args.brand,
      content_item_id: args.itemId,
      target_id: args.targetId,
      content_version: args.contentVersion,
      idempotency_key: args.idempotencyKey,
      status: "running",
      content_sha256: args.contentHash,
      requested_by: actor,
    })
    .select(PUBLICATION_ATTEMPT_COLUMNS)
    .single();

  if (!error && data) {
    return { attempt: parsePublicationAttempt(data), created: true };
  }
  if (isMissingExecutionTable(error)) {
    throw new ContentStorageUnavailableError(error);
  }
  if ((error as SupabaseError | null)?.code !== "23505") {
    throw new ContentWriteError(error);
  }

  const { data: existing, error: existingError } = await client
    .from("content_publication_attempts")
    .select(PUBLICATION_ATTEMPT_COLUMNS)
    .eq("brand_slug", args.brand)
    .eq("idempotency_key", args.idempotencyKey)
    .maybeSingle();
  if (existingError) throw new ContentWriteError(existingError);
  if (!existing) throw new ContentExecutionBusyError();
  const parsed = parsePublicationAttempt(existing);
  if (parsed.status === "failed") {
    const { data: retried, error: retryError } = await client
      .from("content_publication_attempts")
      .update({
        status: "running",
        error_code: null,
        remote_id: null,
        remote_url: null,
        commit_sha: null,
        requested_by: actor,
        started_at: new Date().toISOString(),
        completed_at: null,
      })
      .eq("brand_slug", args.brand)
      .eq("id", parsed.id)
      .eq("status", "failed")
      .select(PUBLICATION_ATTEMPT_COLUMNS)
      .maybeSingle();
    if (retryError) throw new ContentWriteError(retryError);
    if (!retried) throw new ContentExecutionBusyError();
    return { attempt: parsePublicationAttempt(retried), created: true };
  }
  return { attempt: parsed, created: false };
}

export async function completeContentPublicationAttempt(args: {
  brand: string;
  attemptId: string;
  status: "awaiting_merge" | "awaiting_deploy" | "published";
  remoteId?: string;
  remoteUrl?: string;
  commitSha?: string;
  proposedPublicUrl?: string;
}): Promise<ContentPublicationAttempt> {
  const previousStatuses =
    args.status === "awaiting_merge"
      ? ["running"]
      : args.status === "awaiting_deploy"
        ? ["running", "awaiting_merge"]
        : ["running", "awaiting_merge", "awaiting_deploy"];
  const { data, error } = await getServiceClient()
    .from("content_publication_attempts")
    .update({
      status: args.status,
      remote_id: args.remoteId ?? null,
      remote_url: args.remoteUrl ?? null,
      commit_sha: args.commitSha ?? null,
      ...(args.proposedPublicUrl !== undefined
        ? { proposed_public_url: args.proposedPublicUrl }
        : {}),
      completed_at: new Date().toISOString(),
    })
    .eq("brand_slug", args.brand)
    .eq("id", args.attemptId)
    .in("status", previousStatuses)
    .select(PUBLICATION_ATTEMPT_COLUMNS)
    .maybeSingle();
  if (error) throw new ContentWriteError(error);
  if (!data) throw new ContentWriteError();
  return parsePublicationAttempt(data);
}

export async function failContentPublicationAttempt(args: {
  brand: string;
  attemptId: string;
  errorCode: string;
}): Promise<void> {
  const { error } = await getServiceClient()
    .from("content_publication_attempts")
    .update({
      status: "failed",
      error_code: args.errorCode.slice(0, 200),
      completed_at: new Date().toISOString(),
    })
    .eq("brand_slug", args.brand)
    .eq("id", args.attemptId)
    .eq("status", "running");
  if (error) throw new ContentWriteError(error);
}
