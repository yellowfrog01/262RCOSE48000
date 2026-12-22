import path from "node:path";
import Papa from "papaparse";
import { z } from "zod";
import { readArtifactText } from "./artifacts";
import { readCsv } from "../csv";
import { parseDbRunPath, readRunArtifact } from ".";
import {
  CitationByCallSchema,
  FanoutByCallSchema,
  ParsedRunSchema,
  RawResponseSchema,
  type CitationByCall,
  type FanoutByCall,
  type ParsedRun,
  type RawResponse,
} from "@/types";

const FINAL_CITATION_STAGES = new Set([
  "inline_citation",
  "provider_reference",
  "grounding_chunk",
]);

type TraceRow = FanoutByCall | CitationByCall;

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type CallTraceOutcomeState = "available" | "not_measured" | "conflicting";

export interface CallTraceCall {
  /** Stable UI identity. Only `callKey` itself is a canonical call key. */
  id: string;
  callKey: string | null;
  promptId: string;
  promptText: string;
  analysisIntentId: string;
  categoryCode: string;
  subcategory: string;
  engine: string;
  runNumber: number;
  callStatus: string;
  fanoutObservationStatus: string;
  retrievalObservationStatus: string;
  citationObservationStatus: string;
  observedAt: string;
  fanout: FanoutByCall[];
  citations: CitationByCall[];
  finalCitations: CitationByCall[];
  finalCitationObservedEmpty: boolean;
  outcome: ParsedRun | null;
  outcomeState: CallTraceOutcomeState;
  legacyIntentFallback: boolean;
  legacySourceStage: boolean;
  originalQueryExcluded: boolean;
}

export interface CallTraceData {
  fanoutSidecarAvailable: boolean;
  citationSidecarAvailable: boolean;
  parsedArtifactAvailable: boolean;
  originalQueryRowsExcluded: number;
  calls: CallTraceCall[];
}

type MutableCall = Omit<CallTraceCall, "finalCitations" | "finalCitationObservedEmpty" | "outcome" | "outcomeState" | "legacyIntentFallback" | "legacySourceStage"> & {
  parsedOutcomes: ParsedRun[];
};

function text(value: unknown, fallback = ""): string {
  const normalized = String(value ?? "").trim();
  return normalized || fallback;
}

/**
 * The sidecars intentionally omit the original prompt text. It is available in
 * the run's raw trace, but must be joined by the canonical call key — never by
 * a guessed prompt/run combination. Conflicting raw records stay unfilled.
 */
function promptTextsByExactCallKey(rows: readonly RawResponse[]): Map<string, string> {
  const candidates = new Map<string, string | null>();
  for (const row of rows) {
    const callKey = text(row.call_key);
    const promptText = text(row.prompt_text);
    if (!callKey || !promptText) continue;
    if (!candidates.has(callKey)) {
      candidates.set(callKey, promptText);
      continue;
    }
    if (candidates.get(callKey) !== promptText) candidates.set(callKey, null);
  }
  return new Map(
    Array.from(candidates).flatMap(([callKey, promptText]) =>
      promptText ? [[callKey, promptText] as const] : [],
    ),
  );
}

function parseRawJsonl(raw: string | null, label: string): RawResponse[] {
  if (!raw) return [];
  const rows: RawResponse[] = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    const source = line.trim();
    if (!source) continue;
    try {
      const result = RawResponseSchema.safeParse(JSON.parse(source));
      if (result.success) rows.push(result.data);
      else console.warn(`[call-trace] raw trace row failed validation in ${label}:${index + 1}`);
    } catch {
      console.warn(`[call-trace] raw trace JSON parse failed in ${label}:${index + 1}`);
    }
  }
  return rows;
}

function parseRawJsonArray(raw: string | null, label: string): RawResponse[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((row) => {
      const result = RawResponseSchema.safeParse(row);
      if (result.success) return [result.data];
      console.warn(`[call-trace] raw response row failed validation in ${label}`);
      return [];
    });
  } catch {
    console.warn(`[call-trace] raw response JSON parse failed in ${label}`);
    return [];
  }
}

function runIdFromAuditMetadata(raw: string | null): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as { run_id?: unknown };
    const runId = text(parsed.run_id);
    return SAFE_RUN_ID_RE.test(runId) ? runId : "";
  } catch {
    return "";
  }
}

async function fileRawPromptTexts(resultsDir: string): Promise<Map<string, string>> {
  const auditMetadata = await readArtifactText(path.join(resultsDir, "audit_metadata.json"));
  const runId = runIdFromAuditMetadata(auditMetadata);
  if (runId) {
    const rawTrace = await readArtifactText(
      path.join(resultsDir, "runs", runId, "responses.jsonl"),
    );
    const traceRows = parseRawJsonl(rawTrace, `${resultsDir}/runs/${runId}/responses.jsonl`);
    if (traceRows.length > 0) return promptTextsByExactCallKey(traceRows);
  }

  // Legacy/file-only fallback: this contains only the primary response set,
  // so it is used only when the full run trace is unavailable.
  const rawResponses = await readArtifactText(path.join(resultsDir, "raw_responses.json"));
  return promptTextsByExactCallKey(
    parseRawJsonArray(rawResponses, `${resultsDir}/raw_responses.json`),
  );
}

function traceIdentity(row: TraceRow, source: "fanout" | "citation", index: number): {
  id: string;
  callKey: string | null;
} {
  const callKey = text(row.call_key);
  if (callKey) return { id: `call:${callKey}`, callKey };
  // Legacy/malformed rows must remain visible, but are never joined to a parsed
  // outcome using a guessed identity.
  return { id: `legacy:${source}:${index}`, callKey: null };
}

function createCall(id: string, callKey: string | null, row: TraceRow): MutableCall {
  return {
    id,
    callKey,
    promptId: text(row.prompt_id),
    promptText: "",
    analysisIntentId: text(row.analysis_intent_id),
    categoryCode: text(row.category_code),
    subcategory: text(row.subcategory),
    engine: text(row.engine),
    runNumber: row.run_number,
    callStatus: text(row.call_status, "legacy_unknown"),
    fanoutObservationStatus: text(row.fanout_observation_status, "legacy_unknown"),
    retrievalObservationStatus: text(row.retrieval_observation_status, "legacy_unknown"),
    citationObservationStatus: text(row.citation_observation_status, "legacy_unknown"),
    observedAt: text(row.observed_at),
    fanout: [],
    citations: [],
    parsedOutcomes: [],
    originalQueryExcluded: false,
  };
}

function addRowMetadata(call: MutableCall, row: TraceRow): void {
  // Both sidecars originate from the same terminal trace record. Preserve the
  // first non-empty value rather than fabricating a new status from their union.
  if (!call.promptId) call.promptId = text(row.prompt_id);
  if (!call.analysisIntentId) call.analysisIntentId = text(row.analysis_intent_id);
  if (!call.categoryCode) call.categoryCode = text(row.category_code);
  if (!call.subcategory) call.subcategory = text(row.subcategory);
  if (!call.engine) call.engine = text(row.engine);
  if (!call.runNumber) call.runNumber = row.run_number;
  if (!call.observedAt) call.observedAt = text(row.observed_at);
}

function uniqueScopes(scope: string | null | undefined): string[] {
  return Array.from(new Set([scope, "primary", "all"].map((value) => text(value)).filter(Boolean)));
}

function inferredFileScope(dashboardDir: string): string {
  const name = path.basename(dashboardDir);
  if (name === "dashboard") return "primary";
  if (name.startsWith("dashboard_")) return name.slice("dashboard_".length) || "primary";
  return "primary";
}

function fileDashboardDirCandidates(dashboardDir: string): string[] {
  const resultsDir = path.join(dashboardDir, "..");
  return uniqueScopes(inferredFileScope(dashboardDir)).map((scope) =>
    scope === "primary"
      ? path.join(resultsDir, "dashboard")
      : path.join(resultsDir, `dashboard_${scope}`),
  );
}

function parsedArtifactCandidates(scope: string): string[] {
  if (scope === "primary") return ["parsed_results.csv", "parsed_results_all.csv"];
  if (scope === "all") return ["parsed_results_all.csv", "parsed_results.csv"];
  return [`parsed_results_${scope}.csv`, "parsed_results_all.csv", "parsed_results.csv"];
}

function parseCsvText<S extends z.ZodTypeAny>(raw: string, schema: S, label: string): z.infer<S>[] {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed = Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
    transformHeader: (header) => header.trim(),
  });
  const rows: z.infer<S>[] = [];
  for (const row of parsed.data as unknown[]) {
    const result = schema.safeParse(row);
    if (result.success) rows.push(result.data);
    else console.warn(`[call-trace] row failed validation in ${label}:`, result.error.flatten());
  }
  return rows;
}

async function firstFileCsv<S extends z.ZodTypeAny>(
  paths: string[],
  schema: S,
): Promise<{ available: boolean; rows: z.infer<S>[] }> {
  for (const filePath of paths) {
    const rows = await readCsv(filePath, schema);
    if (rows !== null) return { available: true, rows };
  }
  return { available: false, rows: [] };
}

async function firstRunCsv<S extends z.ZodTypeAny>(
  brand: string,
  runId: string,
  paths: string[],
  schema: S,
): Promise<{ available: boolean; rows: z.infer<S>[] }> {
  for (const relPath of paths) {
    const raw = await readRunArtifact(brand, runId, relPath);
    if (raw !== null) {
      return { available: true, rows: parseCsvText(raw, schema, `${brand}/${runId}/${relPath}`) };
    }
  }
  return { available: false, rows: [] };
}

/**
 * Read the two M0-C sidecars and the matching parsed artifact for the current
 * Dashboard scope. DB runs are immutable Storage artifacts; file mode reads
 * the same dashboard/results layout directly.
 */
export async function loadCallTrace(
  dashboardDir: string,
  promptTexts: ReadonlyMap<string, string>,
): Promise<CallTraceData> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const scopes = uniqueScopes(db.scope);
    const [fanout, citations, parsed, rawTrace] = await Promise.all([
      firstRunCsv(
        db.brand,
        db.runId,
        scopes.map((scope) => `dashboard/${scope}/fanout_by_call.csv`),
        FanoutByCallSchema,
      ),
      firstRunCsv(
        db.brand,
        db.runId,
        scopes.map((scope) => `dashboard/${scope}/citations_by_call.csv`),
        CitationByCallSchema,
      ),
      firstRunCsv(db.brand, db.runId, parsedArtifactCandidates(text(db.scope, "primary")), ParsedRunSchema),
      readRunArtifact(db.brand, db.runId, "responses.jsonl"),
    ]);
    return buildCallTrace(fanout.rows, citations.rows, parsed.rows, promptTexts, {
      fanoutSidecarAvailable: fanout.available,
      citationSidecarAvailable: citations.available,
      parsedArtifactAvailable: parsed.available,
    }, promptTextsByExactCallKey(
      parseRawJsonl(rawTrace, `${db.brand}/${db.runId}/responses.jsonl`),
    ));
  }

  const scope = inferredFileScope(dashboardDir);
  const resultsDir = path.join(dashboardDir, "..");
  const dashboardDirs = fileDashboardDirCandidates(dashboardDir);
  const [fanout, citations, parsed, rawPromptTexts] = await Promise.all([
    firstFileCsv(
      dashboardDirs.map((dir) => path.join(dir, "fanout_by_call.csv")),
      FanoutByCallSchema,
    ),
    firstFileCsv(
      dashboardDirs.map((dir) => path.join(dir, "citations_by_call.csv")),
      CitationByCallSchema,
    ),
    firstFileCsv(
      parsedArtifactCandidates(scope).map((name) => path.join(resultsDir, name)),
      ParsedRunSchema,
    ),
    fileRawPromptTexts(resultsDir),
  ]);
  return buildCallTrace(fanout.rows, citations.rows, parsed.rows, promptTexts, {
    fanoutSidecarAvailable: fanout.available,
    citationSidecarAvailable: citations.available,
    parsedArtifactAvailable: parsed.available,
  }, rawPromptTexts);
}

/** Pure call-key join used by the server loader and regression tests. */
export function buildCallTrace(
  fanoutRows: readonly FanoutByCall[],
  citationRows: readonly CitationByCall[],
  parsedRows: readonly ParsedRun[],
  promptTexts: ReadonlyMap<string, string>,
  availability: Pick<
    CallTraceData,
    "fanoutSidecarAvailable" | "citationSidecarAvailable" | "parsedArtifactAvailable"
  > = {
    fanoutSidecarAvailable: true,
    citationSidecarAvailable: true,
    parsedArtifactAvailable: true,
  },
  rawPromptTexts: ReadonlyMap<string, string> = new Map(),
): CallTraceData {
  const calls = new Map<string, MutableCall>();
  const ensure = (row: TraceRow, source: "fanout" | "citation", index: number) => {
    const identity = traceIdentity(row, source, index);
    const existing = calls.get(identity.id);
    if (existing) {
      addRowMetadata(existing, row);
      return existing;
    }
    const created = createCall(identity.id, identity.callKey, row);
    calls.set(identity.id, created);
    return created;
  };

  let originalQueryRowsExcluded = 0;
  fanoutRows.forEach((row, index) => {
    const call = ensure(row, "fanout", index);
    if (row.query_type === "original_query") {
      // SearchAPI's request prompt is useful provenance but is never a fanout.
      call.originalQueryExcluded = true;
      originalQueryRowsExcluded += 1;
      return;
    }
    call.fanout.push(row);
  });
  citationRows.forEach((row, index) => {
    ensure(row, "citation", index).citations.push(row);
  });

  const parsedByCallKey = new Map<string, ParsedRun[]>();
  for (const parsed of parsedRows) {
    const callKey = text(parsed.call_key);
    if (!callKey) continue;
    const group = parsedByCallKey.get(callKey) ?? [];
    group.push(parsed);
    parsedByCallKey.set(callKey, group);
  }

  const result = Array.from(calls.values()).map<CallTraceCall>((call) => {
    const parsedOutcomes = call.callKey ? parsedByCallKey.get(call.callKey) ?? [] : [];
    const outcome = parsedOutcomes.length === 1 ? parsedOutcomes[0] : null;
    const finalCitations = call.citations.filter(
      (citation) => Boolean(citation.url) && FINAL_CITATION_STAGES.has(citation.source_stage),
    );
    const finalCitationObservedEmpty = call.citations.some(
      (citation) => citation.source_stage === "final_citation_none",
    );
    const promptId = call.promptId || outcome?.prompt_id || "";
    const categoryCode = call.categoryCode || outcome?.category_code || "";
    const subcategory = call.subcategory || outcome?.subcategory || "";
    const analysisIntentId = call.analysisIntentId || outcome?.analysis_intent_id || outcome?.intent_id || promptId;
    const legacySourceStage =
      call.citations.some((citation) => citation.source_stage === "legacy_unknown") ||
      [
        call.fanoutObservationStatus,
        call.retrievalObservationStatus,
        call.citationObservationStatus,
      ].some((status) => status === "legacy_unknown");

    return {
      id: call.id,
      callKey: call.callKey,
      promptId,
      promptText:
        (call.callKey ? rawPromptTexts.get(call.callKey) : undefined) ??
        promptTexts.get(promptId) ??
        "",
      analysisIntentId,
      categoryCode,
      subcategory,
      engine: call.engine || outcome?.engine || "",
      runNumber: call.runNumber || outcome?.run_number || 0,
      callStatus: call.callStatus,
      fanoutObservationStatus: call.fanoutObservationStatus,
      retrievalObservationStatus: call.retrievalObservationStatus,
      citationObservationStatus: call.citationObservationStatus,
      observedAt: call.observedAt,
      fanout: call.fanout,
      citations: call.citations,
      finalCitations,
      finalCitationObservedEmpty,
      outcome,
      outcomeState:
        parsedOutcomes.length === 0
          ? "not_measured"
          : parsedOutcomes.length === 1
            ? "available"
            : "conflicting",
      legacyIntentFallback: Boolean(outcome?.intent_fallback_used),
      legacySourceStage,
      originalQueryExcluded: call.originalQueryExcluded,
    };
  });

  result.sort(
    (a, b) =>
      a.promptId.localeCompare(b.promptId, "en") ||
      a.engine.localeCompare(b.engine, "en") ||
      a.runNumber - b.runNumber ||
      a.id.localeCompare(b.id, "en"),
  );

  return {
    ...availability,
    originalQueryRowsExcluded,
    calls: result,
  };
}
