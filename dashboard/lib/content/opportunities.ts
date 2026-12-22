import path from "node:path";
import Papa from "papaparse";
import { z } from "zod";
import { readArtifactText } from "../runs/artifacts";
import { loadCallTrace, type CallTraceCall, type CallTraceData } from "../runs/call-trace";
import { canonicalCitationUrl, classifyCitationContentType } from "../citations";
import { readCsv } from "../csv";
import { parseDbRunPath, readRunArtifact } from "../runs";
import {
  FanoutPromptArtifactSchema,
  OpportunityArtifactSchema,
  OwnedCitationGapSchema,
  type CitationByCall,
  type FanoutPromptArtifact,
  type OpportunityArtifact,
  type OwnedCitationGap,
} from "@/types";

export const CONTENT_OPPORTUNITY_MIN_CALLS = 8;

export interface ContentOpportunityCompetitor {
  name: string;
  keywords: string[];
  domains: string[];
}

export interface ContentOpportunityBrandIdentity {
  name: string;
  keywords: string[];
  domains: string[];
}

export interface CitationPageClassification {
  ok: boolean;
  aboutOurs: boolean;
  aboutCompetitor: boolean;
  matchedOurs: string[];
  matchedCompetitor: string[];
  subject?: "ours" | "competitor" | "neutral";
  subjectCompetitor?: string | null;
  form?: { key: string; label: string };
}

export interface CoverageCell {
  entityKey: string;
  entityLabel: string;
  entityKind: "owned" | "competitor";
  numerator: number;
  denominator: number;
  excludedCalls: number;
  callKeys: string[];
}

export interface ContentCoverageRow {
  id: string;
  analysisIntentId: string;
  categoryCode: string;
  subcategory: string;
  sourceTypeKey: string;
  sourceTypeLabel: string;
  observedCalls: number;
  excludedCalls: number;
  legacyUnknownRows: number;
  sampleLabel: "충분" | "표본 부족";
  mentionedCompetitors: string[];
  cells: CoverageCell[];
  evidenceCallKeys: string[];
}

export interface EmptyFanoutKeyword {
  id: string;
  normalizedQuery: string;
  displayQuery: string;
  occurrenceCalls: number;
  citationObservableCalls: number;
  excludedCitationCalls: number;
  ownedCitationCalls: number;
  engines: string[];
  engineCoverage: { engine: string; occurrenceCalls: number; citationObservableCalls: number }[];
  analysisIntentIds: string[];
  sampleLabel: "충분" | "표본 부족";
  callKeys: string[];
}

export interface ContentOpportunityData {
  coverage: ContentCoverageRow[];
  emptyKeywords: EmptyFanoutKeyword[];
  opportunityArtifacts: OpportunityArtifact[];
  ownedCitationGapArtifacts: OwnedCitationGap[];
  fanoutPromptArtifacts: FanoutPromptArtifact[];
  citationPagesAvailable: boolean;
  originalQueryRowsExcluded: number;
  unassignedCompetitorCitations: number;
  coverageObservedCalls: number;
  coverageExcludedCalls: number;
}

type Entity = {
  key: string;
  label: string;
  kind: "owned" | "competitor";
  aliases: string[];
  domains: string[];
};

type ClassifiedCitation = {
  entity: Entity | null;
  sourceTypeKey: string;
  sourceTypeLabel: string;
  competitorUnassigned: boolean;
};

function normalizedText(value: unknown): string {
  return String(value ?? "").trim();
}

function normalizedMatch(value: string): string {
  return value.trim().toLocaleLowerCase("ko-KR").replace(/\s+/g, " ");
}

export function normalizeFanoutQuery(value: string): string {
  return normalizedMatch(value);
}

function canonicalHost(value: string): string {
  const raw = value.trim();
  if (!raw) return "";
  try {
    return new URL(raw.includes("://") ? raw : `https://${raw}`).hostname
      .toLowerCase()
      .replace(/^www\./, "")
      .replace(/^m\./, "");
  } catch {
    return raw.toLowerCase().replace(/^www\./, "").replace(/^m\./, "").split("/")[0];
  }
}

function hostMatches(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function textMentionsAlias(text: string, aliases: readonly string[]): boolean {
  const haystack = normalizedMatch(text);
  return aliases.some((alias) => {
    const needle = normalizedMatch(alias);
    return needle.length >= 2 && haystack.includes(needle);
  });
}

function unique(values: Iterable<string>): string[] {
  return Array.from(new Set(Array.from(values).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b, "ko"),
  );
}

/** Preserve loader fallback priority while removing duplicate/empty scope names. */
export function contentOpportunityScopeCandidates(requestedScope: string | null | undefined): string[] {
  return Array.from(
    new Set([requestedScope, "primary", "all"].map(normalizedText).filter(Boolean)),
  );
}

function buildEntities(
  brand: ContentOpportunityBrandIdentity,
  competitors: readonly ContentOpportunityCompetitor[],
): Entity[] {
  const owned: Entity = {
    key: "owned",
    label: brand.name || "자사",
    kind: "owned",
    aliases: unique([brand.name, ...brand.keywords].map(normalizedText)),
    domains: unique(brand.domains.map(canonicalHost)),
  };
  const registered = competitors.map<Entity>((competitor, index) => ({
    key: `competitor:${index}:${normalizedMatch(competitor.name)}`,
    label: competitor.name,
    kind: "competitor",
    aliases: unique([competitor.name, ...competitor.keywords].map(normalizedText)),
    domains: unique(competitor.domains.map(canonicalHost)),
  }));
  return [owned, ...registered];
}

function entityFromExactRegisteredSignals(
  citation: CitationByCall,
  page: CitationPageClassification | undefined,
  entities: readonly Entity[],
): { entity: Entity | null; officialDomain: boolean; competitorUnassigned: boolean } {
  const host = canonicalHost(citation.url || citation.domain);
  const domainMatches = entities.filter((entity) => hostMatches(host, entity.domains));
  if (domainMatches.length === 1) {
    return { entity: domainMatches[0], officialDomain: true, competitorUnassigned: false };
  }

  const owned = entities.find((entity) => entity.kind === "owned") ?? null;
  if (page?.ok && page.subject === "ours" && page.aboutOurs && owned) {
    return { entity: owned, officialDomain: false, competitorUnassigned: false };
  }

  if (page?.ok && page.subject === "competitor" && page.aboutCompetitor) {
    const signals = [page.subjectCompetitor ?? "", ...page.matchedCompetitor, citation.title]
      .filter(Boolean)
      .join(" ");
    const matches = entities.filter(
      (entity) => entity.kind === "competitor" && textMentionsAlias(signals, entity.aliases),
    );
    if (matches.length === 1) {
      return { entity: matches[0], officialDomain: false, competitorUnassigned: false };
    }
    return { entity: null, officialDomain: false, competitorUnassigned: true };
  }

  // This is the same deterministic title fallback used by the citation explorer
  // when citation_pages.json has no successful page. Only registered aliases
  // are accepted; category similarity never creates a brand assignment.
  if (!page?.ok) {
    const titleMatches = entities.filter((entity) => textMentionsAlias(citation.title, entity.aliases));
    if (titleMatches.length === 1) {
      return { entity: titleMatches[0], officialDomain: false, competitorUnassigned: false };
    }
  }
  return { entity: null, officialDomain: false, competitorUnassigned: false };
}

function classifyFinalCitation(
  citation: CitationByCall,
  pages: ReadonlyMap<string, CitationPageClassification>,
  entities: readonly Entity[],
): ClassifiedCitation {
  const page = pages.get(canonicalCitationUrl(citation.url));
  const assignment = entityFromExactRegisteredSignals(citation, page, entities);
  const contentType = classifyCitationContentType(citation.url, citation.title, {
    official: assignment.officialDomain,
    cachedForm: page?.form ?? null,
  });
  return {
    entity: assignment.entity,
    sourceTypeKey: contentType.channelKey,
    sourceTypeLabel: contentType.channelLabel,
    competitorUnassigned: assignment.competitorUnassigned,
  };
}

function groupKey(call: CallTraceCall): string {
  return [call.analysisIntentId || call.promptId, call.categoryCode || "UNKNOWN", call.subcategory || "UNSPEC"].join("\u0000");
}

function parsedCompetitorMentions(call: CallTraceCall): string[] {
  if (call.outcomeState !== "available" || !call.outcome) return [];
  return unique(
    [
      call.outcome.competitor_mentioned,
      call.outcome.recommended_competitors,
      call.outcome.target_competitor_mentioned === "Y" ? call.outcome.target_competitor : "",
    ]
      .flatMap((value) => normalizedText(value).split(/[;,|]/))
      .map(normalizedText),
  );
}

export function buildContentOpportunities(
  trace: CallTraceData,
  pages: ReadonlyMap<string, CitationPageClassification>,
  brand: ContentOpportunityBrandIdentity,
  competitors: readonly ContentOpportunityCompetitor[],
  artifacts: {
    opportunity?: OpportunityArtifact[];
    ownedCitationGap?: OwnedCitationGap[];
    fanoutPrompts?: FanoutPromptArtifact[];
    citationPagesAvailable?: boolean;
  } = {},
): ContentOpportunityData {
  const entities = buildEntities(brand, competitors);
  const callsByGroup = new Map<string, CallTraceCall[]>();
  for (const call of trace.calls) {
    const key = groupKey(call);
    const group = callsByGroup.get(key) ?? [];
    group.push(call);
    callsByGroup.set(key, group);
  }

  const coverage: ContentCoverageRow[] = [];
  let unassignedCompetitorCitations = 0;
  let coverageObservedCalls = 0;
  let coverageExcludedCalls = 0;

  for (const group of callsByGroup.values()) {
    const observed = group.filter((call) => call.callKey && call.citationObservationStatus === "observed");
    const excluded = group.filter((call) => call.callKey && call.citationObservationStatus !== "observed");
    coverageObservedCalls += observed.length;
    coverageExcludedCalls += excluded.length;
    if (observed.length === 0) continue;

    const callsByTypeAndEntity = new Map<string, Set<string>>();
    const sourceTypes = new Map<string, string>();
    const evidenceByType = new Map<string, Set<string>>();
    for (const call of observed) {
      for (const citation of call.finalCitations) {
        const classified = classifyFinalCitation(citation, pages, entities);
        sourceTypes.set(classified.sourceTypeKey, classified.sourceTypeLabel);
        if (call.callKey) {
          const typeEvidence = evidenceByType.get(classified.sourceTypeKey) ?? new Set<string>();
          typeEvidence.add(call.callKey);
          evidenceByType.set(classified.sourceTypeKey, typeEvidence);
        }
        if (classified.competitorUnassigned) unassignedCompetitorCitations += 1;
        if (!classified.entity || !call.callKey) continue;
        const cellKey = `${classified.sourceTypeKey}\u0000${classified.entity.key}`;
        const cellCalls = callsByTypeAndEntity.get(cellKey) ?? new Set<string>();
        cellCalls.add(call.callKey);
        callsByTypeAndEntity.set(cellKey, cellCalls);
      }
    }

    const first = group[0];
    const legacyUnknownRows = group.reduce(
      (count, call) => count + call.citations.filter((row) => row.source_stage === "legacy_unknown").length,
      0,
    );
    const mentionedCompetitors = unique(group.flatMap(parsedCompetitorMentions));
    for (const [sourceTypeKey, sourceTypeLabel] of sourceTypes) {
      const cells = entities.map<CoverageCell>((entity) => {
        const callKeys = unique(callsByTypeAndEntity.get(`${sourceTypeKey}\u0000${entity.key}`) ?? []);
        return {
          entityKey: entity.key,
          entityLabel: entity.kind === "owned" ? "자사" : entity.label,
          entityKind: entity.kind,
          numerator: callKeys.length,
          denominator: observed.length,
          excludedCalls: excluded.length,
          callKeys,
        };
      });
      coverage.push({
        id: [groupKey(first), sourceTypeKey].join("\u0000"),
        analysisIntentId: first.analysisIntentId || first.promptId,
        categoryCode: first.categoryCode || "UNKNOWN",
        subcategory: first.subcategory || "UNSPEC",
        sourceTypeKey,
        sourceTypeLabel,
        observedCalls: observed.length,
        excludedCalls: excluded.length,
        legacyUnknownRows,
        sampleLabel: observed.length >= CONTENT_OPPORTUNITY_MIN_CALLS ? "충분" : "표본 부족",
        mentionedCompetitors,
        cells,
        evidenceCallKeys: unique(evidenceByType.get(sourceTypeKey) ?? []),
      });
    }
  }

  coverage.sort((a, b) => {
    const aOwned = a.cells.find((cell) => cell.entityKind === "owned")?.numerator ?? 0;
    const bOwned = b.cells.find((cell) => cell.entityKind === "owned")?.numerator ?? 0;
    const aCompetitor = Math.max(0, ...a.cells.filter((cell) => cell.entityKind === "competitor").map((cell) => cell.numerator));
    const bCompetitor = Math.max(0, ...b.cells.filter((cell) => cell.entityKind === "competitor").map((cell) => cell.numerator));
    return (
      Number(aOwned > 0) - Number(bOwned > 0) ||
      bCompetitor - aCompetitor ||
      a.analysisIntentId.localeCompare(b.analysisIntentId, "ko") ||
      a.sourceTypeLabel.localeCompare(b.sourceTypeLabel, "ko")
    );
  });

  type KeywordAccumulator = { displayQuery: string; calls: Map<string, CallTraceCall> };
  const keywords = new Map<string, KeywordAccumulator>();
  for (const call of trace.calls) {
    if (!call.callKey || call.fanoutObservationStatus !== "observed") continue;
    for (const fanout of call.fanout) {
      if (
        fanout.observation_status !== "observed" ||
        fanout.query_type === "original_query" ||
        !["actual_subquery", "site_operator"].includes(fanout.query_type)
      ) {
        continue;
      }
      const normalized = normalizeFanoutQuery(fanout.raw_query);
      if (!normalized) continue;
      const accumulator = keywords.get(normalized) ?? { displayQuery: fanout.raw_query.trim(), calls: new Map() };
      accumulator.calls.set(call.callKey, call);
      keywords.set(normalized, accumulator);
    }
  }

  const emptyKeywords: EmptyFanoutKeyword[] = [];
  for (const [normalizedQuery, accumulator] of keywords) {
    const calls = Array.from(accumulator.calls.values());
    const citationObservable = calls.filter((call) => call.citationObservationStatus === "observed");
    if (citationObservable.length === 0) continue;
    const ownedCitationCalls = citationObservable.filter((call) =>
      (call.outcomeState === "available" && call.outcome?.owned_cited_state === "observed") ||
      call.finalCitations.some(
        (citation) => classifyFinalCitation(citation, pages, entities).entity?.kind === "owned",
      ),
    );
    if (ownedCitationCalls.length > 0) continue;
    emptyKeywords.push({
      id: normalizedQuery,
      normalizedQuery,
      displayQuery: accumulator.displayQuery,
      occurrenceCalls: calls.length,
      citationObservableCalls: citationObservable.length,
      excludedCitationCalls: calls.length - citationObservable.length,
      ownedCitationCalls: 0,
      engines: unique(calls.map((call) => call.engine)),
      engineCoverage: unique(calls.map((call) => call.engine)).map((engine) => ({
        engine,
        occurrenceCalls: calls.filter((call) => call.engine === engine).length,
        citationObservableCalls: citationObservable.filter((call) => call.engine === engine).length,
      })),
      analysisIntentIds: unique(calls.map((call) => call.analysisIntentId || call.promptId)),
      sampleLabel: citationObservable.length >= CONTENT_OPPORTUNITY_MIN_CALLS ? "충분" : "표본 부족",
      callKeys: unique(citationObservable.flatMap((call) => (call.callKey ? [call.callKey] : []))),
    });
  }
  emptyKeywords.sort(
    (a, b) => b.occurrenceCalls - a.occurrenceCalls || a.normalizedQuery.localeCompare(b.normalizedQuery, "ko"),
  );

  return {
    coverage,
    emptyKeywords,
    opportunityArtifacts: artifacts.opportunity ?? [],
    ownedCitationGapArtifacts: artifacts.ownedCitationGap ?? [],
    fanoutPromptArtifacts: artifacts.fanoutPrompts ?? [],
    citationPagesAvailable: artifacts.citationPagesAvailable ?? pages.size > 0,
    originalQueryRowsExcluded: trace.originalQueryRowsExcluded,
    unassignedCompetitorCitations,
    coverageObservedCalls,
    coverageExcludedCalls,
  };
}

function parseCsvText<S extends z.ZodTypeAny>(raw: string, schema: S, label: string): z.infer<S>[] {
  const parsed = Papa.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
    transformHeader: (header) => header.trim(),
  });
  return (parsed.data as unknown[]).flatMap((row) => {
    const result = schema.safeParse(row);
    if (result.success) return [result.data];
    console.warn(`[content-opportunities] row failed validation in ${label}`);
    return [];
  });
}

async function loadDashboardCsv<S extends z.ZodTypeAny>(
  dashboardDir: string,
  name: string,
  schema: S,
): Promise<z.infer<S>[]> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const scopes = contentOpportunityScopeCandidates(db.scope);
    for (const scope of scopes) {
      const raw = await readRunArtifact(db.brand, db.runId, `dashboard/${scope}/${name}`);
      if (raw !== null) return parseCsvText(raw, schema, `${db.brand}/${db.runId}/${scope}/${name}`);
    }
    return [];
  }
  const resultsDir = path.join(dashboardDir, "..");
  const inferred = path.basename(dashboardDir).startsWith("dashboard_")
    ? path.basename(dashboardDir).slice("dashboard_".length)
    : "primary";
  const dirs = contentOpportunityScopeCandidates(inferred).map((scope) =>
    scope === "primary" ? path.join(resultsDir, "dashboard") : path.join(resultsDir, `dashboard_${scope}`),
  );
  for (const dir of dirs) {
    const rows = await readCsv(path.join(dir, name), schema);
    if (rows !== null) return rows;
  }
  return [];
}

function parseCitationPages(raw: string | null): Map<string, CitationPageClassification> {
  const pages = new Map<string, CitationPageClassification>();
  if (!raw) return pages;
  try {
    const value = JSON.parse(raw) as { pages?: Record<string, Partial<CitationPageClassification>> };
    for (const [url, page] of Object.entries(value.pages ?? {})) {
      pages.set(canonicalCitationUrl(url), {
        ok: page.ok === true,
        aboutOurs: page.aboutOurs === true,
        aboutCompetitor: page.aboutCompetitor === true,
        matchedOurs: Array.isArray(page.matchedOurs) ? page.matchedOurs.map(String) : [],
        matchedCompetitor: Array.isArray(page.matchedCompetitor) ? page.matchedCompetitor.map(String) : [],
        subject: page.subject,
        subjectCompetitor: page.subjectCompetitor ?? null,
        form: page.form,
      });
    }
  } catch {
    console.warn("[content-opportunities] citation_pages.json parse failed");
  }
  return pages;
}

async function loadCitationPages(dashboardDir: string): Promise<{
  available: boolean;
  pages: Map<string, CitationPageClassification>;
}> {
  const db = parseDbRunPath(dashboardDir);
  const raw = db
    ? await readRunArtifact(db.brand, db.runId, "citation_pages.json")
    : await readArtifactText(path.join(dashboardDir, "..", "citation_pages.json"));
  return { available: raw !== null, pages: parseCitationPages(raw) };
}

export async function loadContentOpportunities(
  dashboardDir: string,
  promptTexts: ReadonlyMap<string, string>,
  brand: ContentOpportunityBrandIdentity,
  competitors: readonly ContentOpportunityCompetitor[],
): Promise<ContentOpportunityData> {
  const [trace, citationPages, opportunity, ownedCitationGap, fanoutPrompts] = await Promise.all([
    loadCallTrace(dashboardDir, promptTexts),
    loadCitationPages(dashboardDir),
    loadDashboardCsv(dashboardDir, "opportunity.csv", OpportunityArtifactSchema),
    loadDashboardCsv(dashboardDir, "owned_citation_gap.csv", OwnedCitationGapSchema),
    loadDashboardCsv(dashboardDir, "fanout_prompts.csv", FanoutPromptArtifactSchema),
  ]);
  return buildContentOpportunities(trace, citationPages.pages, brand, competitors, {
    opportunity,
    ownedCitationGap,
    fanoutPrompts,
    citationPagesAvailable: citationPages.available,
  });
}
