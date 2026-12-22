/**
 * 병원 월간 글의 "게시 후 변화": 글이 겨냥한 질문에서 게시 전 마지막 측정과 게시 후 가장 최근 측정의
 * 우리 병원 언급 횟수를 나란히 놓는다. 시간 전후 관측일 뿐 원인 주장이 아니다 — 화면 문구도 그렇게 쓴다.
 *
 * - 기준 시각(pivot) = content_items.published_url_set_at(0028 트리거가 관리). 주소를 정정해도 유지된다.
 * - 회차 시각 = 측정을 시작한 시각(runMeasuredAt). 발행(published_at)만 게시 뒤인 회차를 '게시 후'로 세지 않는다.
 * - 발행된(status='published') 회차만 쓴다.
 * - 전후 합산은 두 회차에 모두 있는 겨냥 질문만 한다(질문 구성이 바뀌면 비교가 왜곡된다).
 * - "언급" = payload.mention_brand 가 참(pipeline/05_aggregate_dashboard.py yn_to_bool 과 같은 판정).
 * - 병원 이름 없이 물은 질문(category_code NEUTRAL)의 결과만 센다 — 월간 지표의 언급 수와 같은 정의.
 *
 * 순수 계산(computeContentImpact·runMeasuredAt·isBrandMentioned·impactText)과 로더(loadContentImpacts)를 나눈다.
 * 이 파일은 서버 전용 모듈을 import 하지 않는다(화면 컴포넌트가 문구 함수를 쓴다). 로더는 호출자가 준 client 만 쓴다.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NEUTRAL_CODE } from "./monthly-metrics";

export type ContentImpactState = "no_targets" | "waiting" | "no_baseline" | "observed";

export interface ImpactCount {
  /** 응답 수(엔진×반복×질문) */
  n: number;
  /** 그중 우리 병원을 언급한 응답 수 */
  mentions: number;
}

export interface ImpactRunPoint extends ImpactCount {
  run_id: string;
  /** 측정 시작 시각(ISO, UTC) */
  measured_at: string;
}

export interface ImpactPromptDetail {
  prompt_id: string;
  /** 게시 전 기준 회차에서 이 질문의 수치. 그 회차에 없던 질문이면 null */
  before: ImpactCount | null;
  /** 게시 후 가장 최근 회차에서 이 질문의 수치. 그 회차에 없던 질문이면 null */
  after: ImpactCount | null;
  /** 전후 합산에 들어갔는가(두 회차에 모두 있음) */
  compared: boolean;
}

export interface ContentImpact {
  state: ContentImpactState;
  pivot: string;
  /** 글이 겨냥한 질문 수 */
  targetCount: number;
  /** 합산에 들어간 질문 수. observed 는 두 회차 교집합, 그 밖에는 수치를 낸 회차에 있던 질문 수 */
  comparedCount: number;
  before: ImpactRunPoint | null;
  after: ImpactRunPoint | null;
  /** 게시 후 회차 수(겨냥 질문 결과가 있는 발행 회차) */
  afterRunCount: number;
  prompts: ImpactPromptDetail[];
}

export interface ImpactRunInput {
  run_id: string;
  status: string;
  created_at: string | null;
  published_at: string | null;
}

export interface ImpactResultInput {
  run_id: string;
  prompt_id: string;
  /** prompt_results.category_code. NEUTRAL(대소문자 무시)만 센다 */
  category_code: string | null;
  mentioned: boolean;
}

/** 병원 이름 없이 물은 질문인가. 월간 지표(monthly-metrics)의 언급 수와 같은 정의다. */
export function isNeutralResult(row: Pick<ImpactResultInput, "category_code">): boolean {
  return String(row.category_code ?? "").trim().toUpperCase() === NEUTRAL_CODE;
}

// ---------------------------------------------------------------- 판정

const TRUTHY_TEXT = new Set(["Y", "YES", "TRUE", "1"]);

/** pipeline/05_aggregate_dashboard.py yn_to_bool 포팅. 문자열은 앞뒤 공백을 지우고 대문자로 본다. */
export function isBrandMentioned(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return TRUTHY_TEXT.has(value.trim().toUpperCase());
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

// run_id 는 측정을 시작할 때 만든다: 03_run_audit make_run_id·audit_pipeline/geo_runs _new_run_id
// (`%Y%m%d-%H%M%S-%f-<slug>`), 03_run_audit_batch(`%Y%m%d-%H%M%S`). 재개해도 바뀌지 않는다.
// 시각대 표시가 없는 그 컴퓨터의 현지 시각이라 한국 시간(+09:00)으로 읽는다.
const RUN_ID_TIME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:$|[-_.])/;
const KST_OFFSET_MS = 9 * 3600_000;

function runIdStartMs(runId: string): number | null {
  const match = RUN_ID_TIME.exec(runId);
  if (!match) return null;
  const [y, mo, d, h, mi, s] = match.slice(1).map(Number);
  const utc = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d ||
    check.getUTCHours() !== h || check.getUTCMinutes() !== mi || check.getUTCSeconds() !== s
  ) {
    return null;
  }
  return utc - KST_OFFSET_MS;
}

function timeMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 회차의 측정 시작 시각. run_id 의 시각(한국 시간으로 읽음), audit_runs.created_at, published_at 중 가장 이른 값.
 * created_at·published_at 은 발행 때 찍히므로 측정 시작보다 늦다 — 이른 쪽을 고르면 '게시 후'로 잘못 세지 않는다.
 * 아무 시각도 없으면 null(그 회차는 쓰지 않는다).
 */
export function runMeasuredAt(run: ImpactRunInput): string | null {
  const candidates = [runIdStartMs(run.run_id), timeMs(run.created_at), timeMs(run.published_at)].filter(
    (ms): ms is number => ms !== null,
  );
  if (candidates.length === 0) return null;
  return new Date(Math.min(...candidates)).toISOString();
}

// ---------------------------------------------------------------- 계산

type Tally = Map<string, ImpactCount>; // prompt_id → 수치

function sum(tally: Tally, promptIds: readonly string[], runId: string, measuredAt: string): ImpactRunPoint {
  let n = 0;
  let mentions = 0;
  for (const id of promptIds) {
    const count = tally.get(id);
    if (!count) continue;
    n += count.n;
    mentions += count.mentions;
  }
  return { run_id: runId, measured_at: measuredAt, n, mentions };
}

export function computeContentImpact(input: {
  pivot: string;
  targetPromptIds: readonly string[];
  runs: readonly ImpactRunInput[];
  results: readonly ImpactResultInput[];
}): ContentImpact {
  // 병원 이름을 넣어 물은 질문(BRAND_ONLY·H2H·COMP_ONLY)은 답에 병원이 거의 늘 나오므로 세지 않는다.
  // 발행 회차에 NEUTRAL 결과가 하나도 없는 겨냥 질문은 질문 수에서도 빠진다.
  const published = new Set(input.runs.filter((run) => run.status === "published").map((run) => run.run_id));
  const requested = new Set(input.targetPromptIds);
  const neutralRows = input.results.filter(
    (row) => requested.has(row.prompt_id) && published.has(row.run_id) && isNeutralResult(row),
  );
  const neutralIds = new Set(neutralRows.map((row) => row.prompt_id));
  const targets = Array.from(requested).filter((id) => neutralIds.has(id));
  const empty: ContentImpact = {
    state: "no_targets",
    pivot: input.pivot,
    targetCount: targets.length,
    comparedCount: 0,
    before: null,
    after: null,
    afterRunCount: 0,
    prompts: [],
  };
  if (targets.length === 0) return empty;
  const pivotMs = timeMs(input.pivot);
  if (pivotMs === null) return empty;

  const tallies = new Map<string, Tally>(); // run_id → 질문별 수치
  for (const row of neutralRows) {
    const tally = tallies.get(row.run_id) ?? new Map<string, ImpactCount>();
    const count = tally.get(row.prompt_id) ?? { n: 0, mentions: 0 };
    count.n += 1;
    if (row.mentioned) count.mentions += 1;
    tally.set(row.prompt_id, count);
    tallies.set(row.run_id, tally);
  }

  const runs = input.runs
    .filter((run) => run.status === "published" && tallies.has(run.run_id))
    .flatMap((run) => {
      const measuredAt = runMeasuredAt(run);
      return measuredAt ? [{ runId: run.run_id, measuredAt, ms: Date.parse(measuredAt) }] : [];
    })
    .sort((a, b) => a.ms - b.ms || a.runId.localeCompare(b.runId));
  const beforeRuns = runs.filter((run) => run.ms <= pivotMs);
  const afterRuns = runs.filter((run) => run.ms > pivotMs);
  const beforeRun = beforeRuns[beforeRuns.length - 1] ?? null;
  const afterRun = afterRuns[afterRuns.length - 1] ?? null;
  const beforeTally = beforeRun ? tallies.get(beforeRun.runId)! : new Map<string, ImpactCount>();
  const afterTally = afterRun ? tallies.get(afterRun.runId)! : new Map<string, ImpactCount>();

  const compared = targets.filter((id) => beforeTally.has(id) && afterTally.has(id));
  const prompts: ImpactPromptDetail[] = targets.map((id) => ({
    prompt_id: id,
    before: beforeTally.get(id) ? { ...beforeTally.get(id)! } : null,
    after: afterTally.get(id) ? { ...afterTally.get(id)! } : null,
    compared: compared.includes(id),
  }));
  const base = { ...empty, prompts, afterRunCount: afterRuns.length };

  if (!afterRun) {
    const present = targets.filter((id) => beforeTally.has(id));
    return {
      ...base,
      state: "waiting",
      comparedCount: present.length,
      before: beforeRun ? sum(beforeTally, present, beforeRun.runId, beforeRun.measuredAt) : null,
    };
  }
  if (!beforeRun || compared.length === 0) {
    const present = targets.filter((id) => afterTally.has(id));
    return {
      ...base,
      state: "no_baseline",
      comparedCount: present.length,
      after: sum(afterTally, present, afterRun.runId, afterRun.measuredAt),
    };
  }
  return {
    ...base,
    state: "observed",
    comparedCount: compared.length,
    before: sum(beforeTally, compared, beforeRun.runId, beforeRun.measuredAt),
    after: sum(afterTally, compared, afterRun.runId, afterRun.measuredAt),
  };
}

// ---------------------------------------------------------------- 문구

export const IMPACT_TITLE = "게시 후 변화";
export const IMPACT_NOTE = "측정 횟수가 적어 우연히 달라질 수 있습니다. 다른 변화와 함께 봐 주세요.";

/** 병원 화면이 NEUTRAL 질문을 부르는 말(ClinicDiagnosis "병원 이름 없이", diagnosis-copy "병원 이름 없이 물었을 때"). */
const QUESTIONS = "이 글이 겨냥한 질문 중 병원 이름 없이 물은 질문";

export interface ImpactText {
  summary: string;
  details: string[];
  note: string;
}

/**
 * 화면 문구. 비율·퍼센트 없이 횟수로, 원인을 말하지 않고 관측만 적는다. 줄었어도 같은 형식이다.
 * no_targets 는 보여 줄 것이 없어 null.
 */
export function impactText(impact: ContentImpact): ImpactText | null {
  const questions = `${QUESTIONS} ${impact.comparedCount}개`;
  const details: string[] = [];
  switch (impact.state) {
    case "no_targets":
      return null;
    case "waiting":
      return { summary: "게시 후 측정이 아직 없어 판단하기 이릅니다.", details, note: IMPACT_NOTE };
    case "no_baseline": {
      const after = impact.after;
      if (!after) return null;
      // before 는 비교하지 않으니 null 이다. 게시 전 회차가 있었는지는 질문별 내역(prompts[].before)으로 안다.
      const hadBaselineRun = impact.prompts.some((prompt) => prompt.before !== null);
      details.push(
        hadBaselineRun
          ? "게시 전 측정에는 지금과 같은 질문이 없어 전후를 견주지 않습니다."
          : "게시 전 측정이 없어 전후를 견주지 않습니다.",
      );
      return { summary: `${questions} · 최근 측정 ${after.n}번 중 ${after.mentions}번 언급`, details, note: IMPACT_NOTE };
    }
    case "observed": {
      const { before, after } = impact;
      if (!before || !after) return null;
      if (impact.comparedCount < impact.targetCount) {
        details.push(
          `병원 이름 없이 물은 질문 ${impact.targetCount}개 중 게시 전·후 측정에 모두 있는 ${impact.comparedCount}개만 셌습니다.`,
        );
      }
      if (impact.afterRunCount > 1) details.push(`게시 후 측정은 ${impact.afterRunCount}번 있었고, 가장 최근 측정을 적었습니다.`);
      return {
        summary: `${questions} · 게시 전 ${before.n}번 중 ${before.mentions}번 언급 → 최근 측정 ${after.n}번 중 ${after.mentions}번 언급`,
        details,
        note: IMPACT_NOTE,
      };
    }
  }
}

// ---------------------------------------------------------------- 로더

type Client = Pick<SupabaseClient, "from">;

export interface ImpactItemInput {
  id: string;
  batch_month?: string | null;
  published_url: string | null;
}

const PAGE = 1000;
const MAX_PAGES = 50;

/** 열이 없다는 오류(0028 적용 전). lib/content/approval.ts isMissingApprovalColumn 과 같은 판별. */
function isMissingSetAtColumn(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string } | null;
  const message = String(candidate?.message ?? "").toLowerCase();
  return candidate?.code === "42703" || candidate?.code === "PGRST204" || message.includes("published_url_set_at");
}

/**
 * 글 id → impact. 대상은 월간 글 중 게시 주소와 그 시각이 있는 글. 그 밖의 글은 맵에 없다(표시 없음).
 * 쿼리는 글·질문 수와 무관하게 표 4개(content_items·targets·audit_runs·prompt_results, 마지막만 행 수에 따라 쪽 나눔).
 * published_url_set_at 은 CONTENT_COLUMNS 와 따로 읽는다 — 0028 적용 전(열 없음)이면 조용히 빈 맵을 돌려준다.
 * 그 밖의 실패는 로그를 남기고 빈 맵이다. 결과가 쪽 상한에 걸려 잘려도 빈 맵이다(틀린 숫자보다 표시 없음이 낫다).
 * 글 목록은 이 함수와 상관없이 그대로 보인다.
 */
export async function loadContentImpacts(
  client: Client,
  brand: string,
  items: readonly ImpactItemInput[],
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<Map<string, ContentImpact>> {
  const pageSize = options.pageSize ?? PAGE;
  const maxPages = options.maxPages ?? MAX_PAGES;
  const out = new Map<string, ContentImpact>();
  const candidates = items.filter((item) => item.batch_month && item.published_url);
  if (candidates.length === 0) return out;
  try {
    const { data: setRows, error: setError } = await client
      .from("content_items")
      .select("id,published_url_set_at")
      .eq("brand_slug", brand);
    if (setError) {
      if (isMissingSetAtColumn(setError)) return out;
      console.error("[clinic-content-impact] published_url_set_at unavailable", setError.message ?? setError);
      return out;
    }
    const pivots = new Map<string, string>();
    for (const row of (setRows ?? []) as Array<{ id: string; published_url_set_at: string | null }>) {
      if (row.published_url_set_at) pivots.set(String(row.id), String(row.published_url_set_at));
    }
    const eligible = candidates.filter((item) => pivots.has(item.id));
    if (eligible.length === 0) return out;

    const { data: targetRows, error: targetError } = await client
      .from("content_item_prompt_targets")
      .select("content_item_id,prompt_id")
      .eq("brand_slug", brand);
    if (targetError) {
      console.error("[clinic-content-impact] targets unavailable", targetError.message ?? targetError);
      return out;
    }
    const eligibleIds = new Set(eligible.map((item) => item.id));
    const targetsByItem = new Map<string, string[]>();
    for (const row of (targetRows ?? []) as Array<{ content_item_id: string; prompt_id: string }>) {
      const itemId = String(row.content_item_id ?? "");
      if (!eligibleIds.has(itemId) || !row.prompt_id) continue;
      targetsByItem.set(itemId, [...(targetsByItem.get(itemId) ?? []), String(row.prompt_id)]);
    }
    const promptIds = Array.from(new Set(Array.from(targetsByItem.values()).flat()));

    let runs: ImpactRunInput[] = [];
    const results: ImpactResultInput[] = [];
    if (promptIds.length > 0) {
      const { data: runRows, error: runError } = await client
        .from("audit_runs")
        .select("run_id,status,created_at,published_at")
        .eq("brand_slug", brand)
        .eq("status", "published");
      if (runError) {
        console.error("[clinic-content-impact] runs unavailable", runError.message ?? runError);
        return out;
      }
      runs = ((runRows ?? []) as ImpactRunInput[]).map((row) => ({
        run_id: String(row.run_id),
        status: String(row.status),
        created_at: row.created_at ?? null,
        published_at: row.published_at ?? null,
      }));
      const runIds = runs.map((row) => row.run_id);
      if (runIds.length > 0) {
        let complete = false;
        for (let page = 0; page < maxPages; page += 1) {
          const { data, error } = await client
            .from("prompt_results")
            .select("id,run_id,prompt_id,category_code,payload")
            .eq("brand_slug", brand)
            .in("prompt_id", promptIds)
            .in("run_id", runIds)
            .order("id", { ascending: true })
            .range(page * pageSize, page * pageSize + pageSize - 1);
          if (error) {
            console.error("[clinic-content-impact] results unavailable", error.message ?? error);
            return out;
          }
          const rows = (data ?? []) as Array<{ run_id: string; prompt_id: string; category_code: string | null; payload: unknown }>;
          for (const row of rows) {
            const payload = row.payload && typeof row.payload === "object" ? (row.payload as Record<string, unknown>) : {};
            results.push({
              run_id: String(row.run_id),
              prompt_id: String(row.prompt_id),
              category_code: row.category_code == null ? null : String(row.category_code),
              mentioned: isBrandMentioned(payload.mention_brand),
            });
          }
          if (rows.length < pageSize) {
            complete = true;
            break;
          }
        }
        if (!complete) {
          console.error("[clinic-content-impact] results truncated — impact hidden", { brand, rows: results.length });
          return out;
        }
      }
    }

    for (const item of eligible) {
      out.set(
        item.id,
        computeContentImpact({
          pivot: pivots.get(item.id)!,
          targetPromptIds: targetsByItem.get(item.id) ?? [],
          runs,
          results,
        }),
      );
    }
    return out;
  } catch (error) {
    console.error("[clinic-content-impact] unavailable", error);
    return new Map();
  }
}
