/**
 * 월간 일괄 생성을 DB 에 쓰지 않고 돌려 보는 시험 경로(scripts/clinic-content-dryrun.ts 가 부른다).
 *
 * - 저장소는 메모리(DryRunBatchStore). 공개·자동 게시·보류 기록·알림·비용 원장 파일은 쓰지 않는다.
 * - 입력은 실제 병원 데이터를 읽기만 해서 만들고(loadBatchInputs), 파일로 저장·재사용할 수 있다.
 * - --confirm-paid 가 없으면 유료 호출 없이 할 일만 알려 준다. 예산은 runMonthlyBatch 의 계량기가 지킨다.
 * - 돌리는 동안 fetch 를 막는다: GET/HEAD(읽기)와 확인된 유료 호출(api.anthropic.com)만 나간다.
 *   메모리 저장소를 거치지 않은 쓰기(PostgREST insert/update/rpc 등)는 즉시 DryRunWriteError 로 끝난다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { listContentItems } from "../content";
import type { ContentItem } from "../content/contracts";
import { contentGenerationModel } from "../content/generation";
import { isValidSlug } from "../paths";
import {
  BATCH_SIZE,
  loadBatchInputs,
  runMonthlyBatch,
  type BatchInputs,
  type BatchStore,
  type CostState,
  type DraftAttemptRecord,
  type MonthlyBatchResult,
} from "./content-batch";
import {
  failureKeysOf,
  formatQualityReport,
  storedQualityItems,
  summarizeQuality,
  type QualityItem,
  type QualitySummary,
  type StoredRunRow,
} from "./content-quality";
import { DEFAULT_STRENGTH_COUNT } from "./content-slate";
import { MemoryBatchStore } from "./memory-batch-store";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
/** dry-run 이 메모리 저장소에서 쓰는 작성자. DB 에는 들어가지 않는다. */
export const DRYRUN_ACTOR_ID = "00000000-0000-4000-8000-000000000000";
const PLACEHOLDER_PREFIX = "dryrun-placeholder-";

export class DryRunWriteError extends Error {
  constructor(what: string) {
    super(`dry-run 에서 막은 쓰기·호출: ${what}`);
    this.name = "DryRunWriteError";
  }
}

// ---------------------------------------------------------------------------
// 인자
// ---------------------------------------------------------------------------

export interface DryRunOptions {
  brand: string;
  month: string;
  /** --baseline: 저장된 달의 기록으로 기준선만 낸다(읽기만, 유료 호출 없음). */
  baseline: boolean;
  budgetUsd: number | null;
  items: number;
  confirmPaid: boolean;
  inputsOut: string | null;
  inputsIn: string | null;
  concurrency: number | undefined;
}

export const DRYRUN_USAGE =
  "사용법: --brand <slug> --month YYYY-MM --budget-usd <금액> [--items 1~8] [--confirm-paid] " +
  "[--inputs-out [경로]] [--inputs-in <경로>] [--concurrency N]\n" +
  "       --brand <slug> --month YYYY-MM --baseline   (저장된 달의 기준선, 읽기만)";

export function defaultInputsPath(brand: string, month: string): string {
  return path.join(os.tmpdir(), "clinic-content-dryrun", `${brand}-${month}-inputs.json`);
}

export function parseDryRunArgs(argv: readonly string[]): DryRunOptions {
  const fail = (why: string): never => {
    throw new Error(`${why}\n${DRYRUN_USAGE}`);
  };
  const value = (name: string): string | null => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return null;
    const next = argv[i + 1];
    return next === undefined || next.startsWith("--") ? "" : next.trim();
  };
  const flag = (name: string) => argv.includes(`--${name}`);

  const brand = value("brand") ?? "";
  const month = value("month") ?? "";
  if (!isValidSlug(brand)) fail("--brand 가 올바르지 않습니다");
  if (!MONTH_RE.test(month)) fail("--month 는 YYYY-MM 입니다");
  const baseline = flag("baseline");

  const budgetRaw = value("budget-usd");
  let budgetUsd: number | null = null;
  if (budgetRaw !== null && budgetRaw !== "") {
    budgetUsd = Number(budgetRaw);
    if (!Number.isFinite(budgetUsd) || budgetUsd < 0) fail("--budget-usd 는 0 이상의 숫자입니다");
  }
  if (!baseline && budgetUsd === null) fail("--budget-usd 는 필수입니다");

  const itemsRaw = value("items");
  const items = itemsRaw === null ? BATCH_SIZE : Number(itemsRaw);
  if (!Number.isInteger(items) || items < 1 || items > BATCH_SIZE) fail(`--items 는 1~${BATCH_SIZE} 정수입니다`);

  const inputsOutRaw = value("inputs-out");
  const inputsIn = value("inputs-in");
  if (inputsIn === "") fail("--inputs-in 은 경로가 필요합니다");
  if (inputsOutRaw !== null && inputsIn !== null) fail("--inputs-out 과 --inputs-in 은 함께 쓸 수 없습니다");

  const concurrencyRaw = value("concurrency");
  const concurrency = concurrencyRaw ? Number(concurrencyRaw) : undefined;
  if (concurrency !== undefined && (!Number.isFinite(concurrency) || concurrency < 1)) fail("--concurrency 는 1 이상입니다");

  return {
    brand,
    month,
    baseline,
    budgetUsd,
    items,
    confirmPaid: flag("confirm-paid"),
    inputsOut: inputsOutRaw === null ? null : inputsOutRaw || defaultInputsPath(brand, month),
    inputsIn,
    concurrency,
  };
}

// ---------------------------------------------------------------------------
// fetch 방어
// ---------------------------------------------------------------------------

function requestOf(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): { url: URL; method: string } {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
  return { url: new URL(href), method: method.toUpperCase() };
}

/**
 * 읽기(GET/HEAD)와 Storage 목록 조회만 통과시키고, 유료 호출(api.anthropic.com)은 allowPaid 일 때만 내보낸다.
 * 그 밖의 POST/PATCH/PUT/DELETE(PostgREST 쓰기, rpc, Storage 업로드 등)는 즉시 던진다.
 */
export function guardFetch(base: typeof fetch, options: { allowPaid: boolean }): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const { url, method } = requestOf(input, init);
    if (url.hostname === "api.anthropic.com") {
      if (!options.allowPaid) throw new DryRunWriteError(`--confirm-paid 없이 유료 호출 ${method} ${url.host}${url.pathname}`);
      return base(input, init);
    }
    if (method === "GET" || method === "HEAD") return base(input, init);
    // Storage 목록 조회는 POST 지만 읽기다(파일 백엔드 폴백).
    if (method === "POST" && url.pathname.includes("/storage/v1/object/list/")) return base(input, init);
    throw new DryRunWriteError(`${method} ${url.host}${url.pathname}`);
  }) as typeof fetch;
}

async function withFetchGuard<T>(allowPaid: boolean, work: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = guardFetch(original, { allowPaid });
  try {
    return await work();
  } finally {
    globalThis.fetch = original;
  }
}

// ---------------------------------------------------------------------------
// 메모리 저장소
// ---------------------------------------------------------------------------

interface ItemRecord {
  outcome: "passed" | "failed";
  attempts: DraftAttemptRecord[] | null;
  errorCode: string | null;
  costUsd: number | null;
}

/** 메모리 저장소 + 측정 기록. 공개(reveal)는 dry-run 에서 일어나면 안 되므로 던진다. */
export class DryRunBatchStore extends MemoryBatchStore {
  readonly records = new Map<string, ItemRecord>();
  private readonly runItems = new Map<string, string>();
  private runCount = 0;

  override async beginRun(args?: Parameters<BatchStore["beginRun"]>[0]): Promise<string> {
    this.runCount += 1;
    const runId = `dryrun-${this.runCount}`;
    if (args) this.runItems.set(runId, args.item.id);
    return runId;
  }

  override async failRun(brand: string, runId: string, code: string, details?: Parameters<BatchStore["failRun"]>[3]) {
    await super.failRun(brand, runId, code, details);
    const itemId = this.runItems.get(runId);
    if (!itemId) return;
    this.records.set(itemId, {
      outcome: "failed",
      attempts: details?.diagnostics.attempts ?? null,
      errorCode: code,
      costUsd: details?.usage?.cost_usd ?? null,
    });
  }

  override async savePassed(args: Parameters<BatchStore["savePassed"]>[0]) {
    const saved = await super.savePassed(args);
    this.records.set(args.item.id, {
      outcome: "passed",
      attempts: args.attempts ?? null,
      errorCode: null,
      costUsd: args.usage.cost_usd ?? null,
    });
    return saved;
  }

  override async reveal(): Promise<number> {
    throw new DryRunWriteError("reveal(공개)");
  }

  /** 글 수를 줄일 때 나머지 칸을 판정 통과로 채워 둔다. 측정에서는 뺀다. */
  seedPlaceholders(month: string, count: number): void {
    for (let i = 0; i < count; i += 1) {
      const now = new Date().toISOString();
      this.items.push({
        id: `${PLACEHOLDER_PREFIX}${i + 1}`,
        brand_slug: this.brand,
        title: `(dry-run 빈칸 ${i + 1})`,
        topic: "(dry-run 빈칸)",
        content_type: "guide",
        length: "medium",
        goal: "(dry-run 빈칸)",
        status: "drafting",
        summary: "",
        body_markdown: "",
        meta_title: "",
        meta_description: "",
        slug: "",
        target_axis: "",
        published_url: null,
        created_by: this.actorId,
        updated_by: null,
        version: 1,
        created_at: now,
        updated_at: now,
        // 강점 칸부터 채워, 실제로 만드는 글은 진단 공백 주제가 먼저 오게 한다.
        content_kind: i < DEFAULT_STRENGTH_COUNT ? "strength" : "gap",
        rationale: "",
        batch_month: month,
        batch_slate_id: `${PLACEHOLDER_PREFIX}${i + 1}`,
        visible_at: null,
        image_prompts: null,
        qa_passed_version: 1,
      } as ContentItem);
    }
  }

  qualityItems(month: string): QualityItem[] {
    return this.items
      .filter((item) => item.batch_month === month && !item.id.startsWith(PLACEHOLDER_PREFIX))
      .flatMap((item): QualityItem[] => {
        const record = this.records.get(item.id);
        if (!record) return [];
        return [
          {
            itemId: item.id,
            title: item.title,
            outcome: record.outcome,
            reviewNotes: record.outcome === "passed" ? (this.reviewNotes.get(item.id) ?? []) : [],
            failureKeys: record.outcome === "failed" ? failureKeysOf(record.attempts ?? [], record.errorCode) : [],
            attempts: record.attempts ? record.attempts.length : null,
            costUsd: record.costUsd,
          },
        ];
      });
  }
}

// ---------------------------------------------------------------------------
// 입력 파일
// ---------------------------------------------------------------------------

const SECRET_ENV = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "SEARCHAPI_API_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
];
const SECRET_PATTERN = /sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./u;

/** 입력 파일에 키·토큰이 섞였는지. 섞였으면 쓰지 않는다. */
export function assertNoSecrets(text: string): void {
  for (const name of SECRET_ENV) {
    const secret = process.env[name]?.trim();
    if (secret && secret.length >= 8 && text.includes(secret)) throw new Error(`입력 파일에 ${name} 값이 들어 있어 저장하지 않습니다`);
  }
  if (SECRET_PATTERN.test(text)) throw new Error("입력 파일에 키·토큰 모양의 문자열이 있어 저장하지 않습니다");
}

interface InputsFile {
  version: 1;
  brand: string;
  month: string;
  saved_at: string;
  inputs: BatchInputs;
}

export function saveInputsFile(file: string, brand: string, month: string, inputs: BatchInputs, now = new Date()): void {
  const payload: InputsFile = { version: 1, brand, month, saved_at: now.toISOString(), inputs };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  assertNoSecrets(text);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
}

export function readInputsFile(file: string, brand: string): BatchInputs {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<InputsFile>;
  if (parsed.version !== 1 || !parsed.inputs || typeof parsed.inputs !== "object") {
    throw new Error(`입력 파일 형식이 아닙니다: ${file}`);
  }
  if (parsed.brand !== brand) throw new Error(`입력 파일의 병원(${parsed.brand})이 --brand(${brand})와 다릅니다`);
  const inputs = parsed.inputs;
  if (!inputs.knowledge || !Array.isArray(inputs.recommendations) || !Array.isArray(inputs.strengthCandidates)) {
    throw new Error(`입력 파일에 일괄 생성 입력이 없습니다: ${file}`);
  }
  return inputs;
}

// ---------------------------------------------------------------------------
// 실행
// ---------------------------------------------------------------------------

export interface DryRunDeps {
  /** 실제 병원 데이터를 읽어 입력을 만든다(기본: 다른 달 공개 글을 읽고 loadBatchInputs). */
  loadInputs?: (brand: string) => Promise<BatchInputs | null>;
  /** 유료 모드에서만 부른다. */
  createClient?: () => Anthropic;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface DryRunPlanReport {
  mode: "plan";
  brand: string;
  month: string;
  items: number;
  budgetUsd: number;
  model: string;
  inputs: string;
  inputsSavedTo: string | null;
}

export interface DryRunPaidReport {
  mode: "paid";
  brand: string;
  month: string;
  items: number;
  budgetUsd: number;
  model: string;
  result: MonthlyBatchResult;
  summary: QualitySummary;
  perItem: QualityItem[];
  costUsd: number;
}

async function defaultLoadInputs(brand: string): Promise<BatchInputs | null> {
  const listed = await listContentItems(brand);
  // 운영과 같게: 공개된 다른 달 글은 발행 이력으로 친다(같은 주제를 다시 고르지 않게).
  const existing = listed.items.filter((item) => !item.batch_month || item.visible_at);
  return loadBatchInputs(brand, existing);
}

/** 운영 일괄 생성과 같은 설정. fetch 방어가 걸린 뒤에 만들어야 방어된 fetch 를 쓴다(SDK 는 생성 시 fetch 를 잡는다). */
function defaultCreateClient(): Anthropic {
  return new Anthropic({ timeout: 60_000, maxRetries: 1 });
}

export async function runContentDryRun(
  options: DryRunOptions,
  deps: DryRunDeps = {},
): Promise<DryRunPlanReport | DryRunPaidReport> {
  if (options.baseline) throw new Error("기준선은 loadStoredQuality 로 냅니다");
  if (options.budgetUsd === null) throw new Error("--budget-usd 는 필수입니다");
  const budgetUsd = options.budgetUsd;
  const log = deps.log ?? ((line: string) => console.error(line));
  const model = contentGenerationModel();

  return withFetchGuard(options.confirmPaid, async () => {
    const needInputsNow = options.inputsIn !== null || options.inputsOut !== null || options.confirmPaid;
    let inputs: BatchInputs | null = null;
    let inputsLabel = "실행할 때 병원 데이터를 읽어 만듦(읽기만)";
    if (needInputsNow) {
      if (options.inputsIn) {
        inputs = readInputsFile(options.inputsIn, options.brand);
        inputsLabel = `파일 ${options.inputsIn}`;
      } else {
        inputs = await (deps.loadInputs ?? defaultLoadInputs)(options.brand);
        inputsLabel = "병원 데이터를 읽어 만듦(읽기만)";
        if (inputs && options.inputsOut) {
          saveInputsFile(options.inputsOut, options.brand, options.month, inputs, deps.now?.() ?? new Date());
          log(`입력을 저장했습니다: ${options.inputsOut}`);
        }
      }
    }

    if (!options.confirmPaid) {
      const plan: DryRunPlanReport = {
        mode: "plan",
        brand: options.brand,
        month: options.month,
        items: options.items,
        budgetUsd,
        model,
        inputs: inputsLabel,
        inputsSavedTo: inputs && options.inputsOut ? options.inputsOut : null,
      };
      log(
        [
          "유료 호출 없이 할 일만 보여 줍니다(--confirm-paid 를 붙이면 실제로 생성합니다).",
          `- 병원 ${options.brand}, ${options.month}, 글 ${options.items}편, 예산 $${budgetUsd}, 모델 ${model}`,
          `- 입력: ${inputsLabel}`,
          "- 저장소: 메모리(DB·공개·보류 기록·알림·비용 원장 없음)",
          "- 호출: 글마다 계획 1 + 원고 1~3 + 판정, review 가 있으면 고쳐 쓰기 1 + 판정. 예산을 넘기 전에 멈춥니다",
        ].join("\n"),
      );
      return plan;
    }

    if (!inputs) throw new Error("입력을 만들지 못했습니다(진단 결과 없음)");
    const store = new DryRunBatchStore(options.brand, DRYRUN_ACTOR_ID);
    store.seedPlaceholders(options.month, BATCH_SIZE - options.items);
    const client = (deps.createClient ?? defaultCreateClient)();
    const costStates: CostState[] = [];
    const loaded = inputs;
    const result = await runMonthlyBatch(options.brand, options.month, {
      client,
      store,
      actorId: DRYRUN_ACTOR_ID,
      budgetUsd,
      autopublish: false,
      costSink: (state) => costStates.push(state),
      relatedLinks: async () => [],
      loadInputs: async () => loaded,
      now: deps.now,
      concurrency: options.concurrency,
    });
    const perItem = store.qualityItems(options.month);
    const summary = summarizeQuality(perItem, { costUsd: result.costUsd });
    log(formatQualityReport(summary, perItem));
    if (result.holdReason === "budget_cap") log(`예산 $${budgetUsd} 에 닿아 멈췄습니다.`);
    return {
      mode: "paid",
      brand: options.brand,
      month: options.month,
      items: options.items,
      budgetUsd,
      model,
      result,
      summary,
      perItem,
      costUsd: result.costUsd,
    };
  });
}

// ---------------------------------------------------------------------------
// 저장된 달의 기준선(읽기만)
// ---------------------------------------------------------------------------

export interface StoredQualityReport {
  mode: "baseline";
  brand: string;
  month: string;
  summary: QualitySummary;
  perItem: QualityItem[];
  /** 비용은 생성 run 의 cost_usd 합(계획·원고). 판정 비용은 run 에 남지 않아 빠진다. */
  costScope: "generation_runs_only";
}

/** 이미 DB 에 있는 달의 글과 생성 run 으로 같은 표를 낸다. select 만 한다. */
export async function loadStoredQuality(
  client: Pick<SupabaseClient, "from">,
  brand: string,
  month: string,
): Promise<StoredQualityReport> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  if (!MONTH_RE.test(month)) throw new Error(`invalid month: ${month}`);
  const listed = await listContentItems(brand, client);
  if (!listed.availability) throw new Error("content_items 를 읽지 못했습니다");
  const items = listed.items.filter((item) => item.batch_month === month);
  let runs: StoredRunRow[] = [];
  if (items.length > 0) {
    const { data, error } = await client
      .from("content_generation_runs")
      .select("content_item_id, status, error_code, qa_json, cost_usd, started_at")
      .eq("brand_slug", brand)
      .in("content_item_id", items.map((item) => item.id));
    if (error) throw new Error(`content_generation_runs 를 읽지 못했습니다: ${error.message}`);
    runs = (data ?? []) as StoredRunRow[];
  }
  const perItem = storedQualityItems(items, runs);
  return {
    mode: "baseline",
    brand,
    month,
    summary: summarizeQuality(perItem),
    perItem,
    costScope: "generation_runs_only",
  };
}
