/**
 * 병원 월간 글: 내용 확인 기록과 게시 주소 기록(서버 전용). 라우트는 handleConfirm / handlePublishedUrl 만 부른다.
 *
 * 규칙
 * - 확인은 "그때 그 글"에 대한 기록이다. 본문 해시(제목·요약·본문·이미지 프롬프트)가 바뀌면 이전 확인은 효력을 잃는다.
 * - 저장하는 해시는 서버가 방금 읽은 글에서 계산한다. 클라이언트가 보낸 해시는 "화면에 보인 글이 아직 같은 글인가"만 가린다.
 * - 고객에게 보이지 않는 글(공개 전·판정 뒤 수정됨)은 있는지조차 알려 주지 않는다(404).
 * - 게시 주소는 표시용이다. 서버가 그 주소로 요청을 보내지 않는다.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import type { BrandCapability } from "../access";
import type { Session } from "../auth";
import { isSharedHost, ownedPrefixFromUrl, urlMatchesPrefix } from "../brands/shared-hosts";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  ContentVersionConflictError,
  ContentWriteError,
  getContentItem,
  listContentItems,
  setBatchPublishedUrl,
} from "../content";
import {
  ContentMutationNotAllowedError,
  isContentVisibleToCustomer,
  type ClinicImagePrompt,
  type ContentItem,
} from "../content/contracts";
import { isValidSlug } from "../paths";
import type { ClinicContentView } from "../../components/clinic/ClinicContentList";
import { STALE_CONTENT_TEXT, type ClinicReviewNote } from "./content-copy";
import { loadContentImpacts } from "./content-impact";

export interface ContentConfirmation {
  content_item_id: string;
  content_hash: string;
  confirmed_at: string;
}

type HashedFields = Pick<ContentItem, "title" | "summary" | "body_markdown" | "image_prompts">;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

/** 제목·요약·본문·이미지 프롬프트(이 순서)의 정규화 JSON 에 대한 sha256. 메타 제목·설명·slug·version 은 넣지 않는다. */
export function contentHash(item: HashedFields): string {
  const imagePrompts: ClinicImagePrompt[] = item.image_prompts ?? [];
  const json = JSON.stringify([
    ["title", item.title],
    ["summary", item.summary],
    ["body_markdown", item.body_markdown],
    ["image_prompts", canonical(imagePrompts)],
  ]);
  return createHash("sha256").update(json).digest("hex");
}

/** 가장 최근 확인 기록이 지금 글과 같은 글에 대한 것인가. */
export function isConfirmed(
  item: HashedFields & Pick<ContentItem, "id">,
  latest: ContentConfirmation | null,
): boolean {
  return Boolean(latest && latest.content_item_id === item.id && latest.content_hash === contentHash(item));
}

const MAX_URL_LENGTH = 2048;

export interface PublishedUrlCheck {
  ok: boolean;
  warning?: string;
  /** 저장할 정규화된 주소 */
  url?: string;
  error?: string;
}

function sameSite(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** 홈페이지 주소에서 비교용 도메인(소문자, www 제거)을 뽑는다. */
export function clinicDomainsFromUrl(brandUrl: string | null | undefined): string[] {
  if (!brandUrl) return [];
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(brandUrl) ? brandUrl : `https://${brandUrl}`).hostname.toLowerCase();
    return host ? [host.replace(/^www\./, "")] : [];
  } catch {
    return [];
  }
}

/** 공유 호스트 위의 병원 주소 접두사. 설정값과 홈페이지 주소에서 뽑은 값을 합친다. */
export function clinicPrefixesFrom(brandUrl: string | null | undefined, configured: readonly string[] | null | undefined): string[] {
  const fromUrl = brandUrl ? ownedPrefixFromUrl(brandUrl) : null;
  return Array.from(new Set([...(configured ?? []), ...(fromUrl ? [fromUrl] : [])]));
}

/**
 * 게시 주소 검사. http/https 만, 길이 제한, 계정 정보(user:pw@) 거부.
 * 병원 도메인이 아니면 경고만 하고 저장은 허용한다(네이버 블로그 등 외부 채널이 흔하다).
 */
export function validatePublishedUrl(
  url: string,
  clinicDomains: string[],
  ownedUrlPrefixes: readonly string[] = [],
): PublishedUrlCheck {
  const raw = url.trim();
  if (!raw) return { ok: false, error: "주소를 입력해 주세요." };
  if (raw.length > MAX_URL_LENGTH) return { ok: false, error: "주소가 너무 깁니다." };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "주소 형식이 올바르지 않습니다. https:// 로 시작하는 주소를 넣어 주세요." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "http 또는 https 로 시작하는 주소만 저장할 수 있습니다." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "아이디나 비밀번호가 들어간 주소는 저장할 수 없습니다." };
  }
  if (!parsed.hostname) return { ok: false, error: "주소 형식이 올바르지 않습니다." };
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  // 네이버 블로그 같은 공유 호스트는 소유 근거가 아니다. 그런 곳은 "호스트/첫 경로" 접두사로만 본다.
  const domains = clinicDomains
    .map((domain) => domain.toLowerCase().replace(/^www\./, ""))
    .filter((domain) => domain && !isSharedHost(domain));
  const prefixes = ownedUrlPrefixes.filter(Boolean);
  const known = domains.length > 0 || prefixes.length > 0;
  const owned = domains.some((domain) => sameSite(host, domain)) || prefixes.some((prefix) => urlMatchesPrefix(raw, prefix));
  const warning =
    known && !owned
      ? "병원 홈페이지 주소가 아닙니다. 블로그 등 다른 곳에 올린 글이라면 그대로 저장해도 됩니다."
      : undefined;
  return { ok: true, url: raw, ...(warning ? { warning } : {}) };
}

// ---------------------------------------------------------------- 저장소

type Client = Pick<SupabaseClient, "from">;

async function latestConfirmation(client: Client, itemId: string): Promise<ContentConfirmation | null> {
  const { data, error } = await client
    .from("content_confirmations")
    .select("content_item_id,content_hash,confirmed_at")
    .eq("content_item_id", itemId)
    .order("confirmed_at", { ascending: false })
    .limit(1);
  if (error) throw new ContentWriteError(error);
  const row = (data as ContentConfirmation[] | null)?.[0];
  return row ?? null;
}

async function insertConfirmation(
  client: Client,
  itemId: string,
  accountId: string,
  hash: string,
): Promise<ContentConfirmation> {
  const { data, error } = await client
    .from("content_confirmations")
    .insert({ content_item_id: itemId, account_id: accountId, content_hash: hash })
    .select("content_item_id,content_hash,confirmed_at")
    .single();
  if (error || !data) throw new ContentWriteError(error);
  return data as ContentConfirmation;
}

/** 화면용: 글 id 별 최신 확인 기록. */
export async function loadLatestConfirmations(
  itemIds: readonly string[],
  client: Client,
): Promise<Map<string, ContentConfirmation>> {
  const latest = new Map<string, ContentConfirmation>();
  for (const id of itemIds) {
    const row = await latestConfirmation(client, id);
    if (row) latest.set(id, row);
  }
  return latest;
}

function compactText(value: string): string {
  return value.normalize("NFKC").replace(/[\s*_`#>|]/gu, "");
}

function parseReviewNotes(value: unknown): ClinicReviewNote[] {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>).review_notes : null;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { clause, sentence, reason } = entry as Record<string, unknown>;
    if (typeof sentence !== "string" || !sentence.trim()) return [];
    return [{ clause: typeof clause === "string" ? clause : "", sentence, reason: typeof reason === "string" ? reason : "" }];
  });
}

/**
 * 글 id 별 원장 확인 표시(최신 성공 생성 run 의 qa_json.review_notes). 지금 글에 남아 있는 문장만 돌려준다.
 * 테이블·컬럼이 없거나 읽지 못하면 빈 맵 — 표시가 없을 뿐 화면은 동작한다.
 */
export async function loadReviewNotes(
  client: Client,
  brand: string,
  items: ReadonlyArray<Pick<ContentItem, "id" | "title" | "summary" | "body_markdown">>,
): Promise<Map<string, ClinicReviewNote[]>> {
  const result = new Map<string, ClinicReviewNote[]>();
  if (items.length === 0) return result;
  try {
    for (const item of items) {
      // 글마다 최신 성공 run 하나. 확인 기록(loadLatestConfirmations)과 같은 방식이다.
      const { data, error } = await client
        .from("content_generation_runs")
        .select("qa_json")
        .eq("brand_slug", brand)
        .eq("content_item_id", item.id)
        .eq("status", "succeeded")
        .order("started_at", { ascending: false })
        .limit(1);
      if (error) {
        console.error("[clinic-content] review notes unavailable", error.message);
        return result;
      }
      const qa = (data as Array<{ qa_json: unknown }> | null)?.[0]?.qa_json;
      const text = compactText(`${item.title}\n${item.summary}\n${item.body_markdown}`);
      const notes = parseReviewNotes(qa).filter((note) => text.includes(compactText(note.sentence)));
      if (notes.length > 0) result.set(item.id, notes);
    }
  } catch (error) {
    console.error("[clinic-content] review notes unavailable", error);
  }
  return result;
}

export interface ClinicContentViews {
  views: ClinicContentView[];
  unavailable: boolean;
}

/**
 * 병원 화면용 글 목록: 고객에게 보이는 월간 글만, 저장된 순서(오래된 것부터)로, 메타 필드 없이.
 * 저장소를 못 읽으면 unavailable — 화면은 사유를 지어내지 않고 "불러오지 못했다"만 말한다.
 */
export async function loadClinicContentViews(brand: string, client: Client): Promise<ClinicContentViews> {
  try {
    const result = await listContentItems(brand, client);
    if (!result.availability) return { views: [], unavailable: true };
    const items = result.items
      .filter((item) => item.batch_month && isContentVisibleToCustomer(item))
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1));
    const confirmations = await loadLatestConfirmations(items.map((item) => item.id), client);
    const reviewNotes = await loadReviewNotes(client, brand, items);
    // 게시 후 변화. 못 읽으면 빈 맵 — 글 목록은 그대로 보인다.
    const impacts = await loadContentImpacts(client, brand, items);
    return {
      unavailable: false,
      views: items.map((item) => ({
        id: item.id,
        title: item.title,
        summary: item.summary,
        body_markdown: item.body_markdown,
        image_prompts: item.image_prompts ?? null,
        content_kind: item.content_kind ?? null,
        rationale: item.rationale ?? null,
        published_url: item.published_url,
        batch_month: item.batch_month ?? null,
        hash: contentHash(item),
        confirmed: isConfirmed(item, confirmations.get(item.id) ?? null),
        confirmedAt: confirmations.get(item.id)?.confirmed_at ?? null,
        reviewNotes: reviewNotes.get(item.id) ?? [],
        impact: impacts.get(item.id) ?? null,
      })),
    };
  } catch (error) {
    console.error("[clinic-content] views unavailable", error instanceof ContentWriteError ? error.cause : error);
    return { views: [], unavailable: true };
  }
}

/** 홈 할 일: 이번 달 글 중 고객에게 보이고 아직 게시 주소가 없는 글 수. 못 읽으면 null(홈은 카드를 숨긴다). */
export async function loadClinicContentCount(brand: string, client?: Client, now = new Date()): Promise<number | null> {
  try {
    const result = await listContentItems(brand, client);
    if (!result.availability) return null;
    const month = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 7); // 한국시간 이번 달
    return result.items.filter(
      (item) => item.batch_month === month && isContentVisibleToCustomer(item) && !item.published_url,
    ).length;
  } catch (error) {
    if (!(error instanceof ContentStorageUnavailableError)) throw error;
    return null;
  }
}

// ---------------------------------------------------------------- 라우트 처리

export type ConfirmAuthorization =
  | { ok: true; session: Session }
  | { ok: false; status: number };

export interface ContentConfirmDeps {
  authorize: (brand: string, capability: BrandCapability) => Promise<ConfirmAuthorization>;
  client: () => Client;
  clinicDomains: (brand: string) => Promise<string[]>;
  /** 공유 호스트 위의 병원 주소 접두사. 없으면 도메인만 본다. */
  clinicPrefixes?: (brand: string) => Promise<string[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (body: unknown, status = 200) => NextResponse.json(body, { status });
const deny = (status: number) =>
  new NextResponse(status === 401 ? "unauthorized" : "forbidden", { status });

async function readObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 글을 읽는다. 없거나, 다른 병원 글이거나, 고객에게 안 보이는 글이면 null. */
async function loadVisibleItem(client: Client, brand: string, id: string): Promise<ContentItem | null> {
  try {
    const item = await getContentItem(brand, id, client);
    return isContentVisibleToCustomer(item) ? item : null;
  } catch (error) {
    if (error instanceof ContentNotFoundError) return null;
    throw error;
  }
}

function failure(error: unknown, tag: string): NextResponse {
  if (error instanceof ContentStorageUnavailableError) return json({ error: error.code }, 503);
  if (error instanceof ContentVersionConflictError || error instanceof ContentMutationNotAllowedError) {
    return json({ error: error.code }, 409);
  }
  console.error(`[${tag}] failed`, error instanceof ContentWriteError ? error.cause : error);
  return json({ error: "content_request_failed" }, 500);
}

/** POST body: { hash: string } — 화면에 보인 글의 해시. 필수다. 무엇을 보고 확인했는지가 이 기록의 전부다. */
export async function handleConfirm(
  req: Request,
  params: { brand: string; id: string },
  deps: ContentConfirmDeps,
): Promise<NextResponse> {
  if (!isValidSlug(params.brand) || !UUID.test(params.id)) return json({ error: "invalid_request" }, 400);
  const auth = await deps.authorize(params.brand, "content:confirm");
  if (!auth.ok) return deny(auth.status);
  // 확인은 병원이 글의 책임을 진다는 기록이다. 운영자가 대신 남기면 기록의 의미가 없어진다.
  if (auth.session.admin) return json({ error: "admin_cannot_confirm" }, 403);

  const body = await readObject(req);
  if (!body) return json({ error: "invalid_request" }, 400);
  if (typeof body.hash !== "string" || !/^[0-9a-f]{64}$/.test(body.hash)) {
    return json({ error: "invalid_request" }, 400);
  }

  try {
    const client = deps.client();
    const item = await loadVisibleItem(client, params.brand, params.id);
    if (!item) return json({ error: "content_not_found" }, 404);
    const hash = contentHash(item);
    if (body.hash !== hash) {
      return json({ error: "stale_content", message: STALE_CONTENT_TEXT }, 409);
    }
    const latest = await latestConfirmation(client, item.id);
    const confirmation =
      latest && latest.content_hash === hash
        ? latest
        : await insertConfirmation(client, item.id, auth.session.sub, hash);
    return json({ ok: true, hash, confirmedAt: confirmation.confirmed_at });
  } catch (error) {
    return failure(error, "content-confirm");
  }
}

/** POST body: { url: string | null } — null 은 지우기. */
export async function handlePublishedUrl(
  req: Request,
  params: { brand: string; id: string },
  deps: ContentConfirmDeps,
): Promise<NextResponse> {
  if (!isValidSlug(params.brand) || !UUID.test(params.id)) return json({ error: "invalid_request" }, 400);
  const auth = await deps.authorize(params.brand, "content:report-url");
  if (!auth.ok) return deny(auth.status);

  const body = await readObject(req);
  if (!body || !("url" in body) || (body.url !== null && typeof body.url !== "string")) {
    return json({ error: "invalid_request" }, 400);
  }

  let url: string | null = null;
  let warning: string | undefined;
  if (body.url !== null && body.url.trim() !== "") {
    const check = validatePublishedUrl(
      body.url,
      await deps.clinicDomains(params.brand),
      (await deps.clinicPrefixes?.(params.brand)) ?? [],
    );
    if (!check.ok) return json({ error: "invalid_url", message: check.error }, 400);
    url = check.url ?? null;
    warning = check.warning;
  }

  try {
    const client = deps.client();
    const item = await loadVisibleItem(client, params.brand, params.id);
    if (!item) return json({ error: "content_not_found" }, 404);
    const saved = await setBatchPublishedUrl(params.brand, auth.session.sub, item.id, url, client);
    return json({ ok: true, url: saved.published_url, ...(warning ? { warning } : {}) });
  } catch (error) {
    return failure(error, "content-published-url");
  }
}
