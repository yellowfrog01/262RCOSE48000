#!/usr/bin/env tsx
/**
 * 인용된 외부 페이지 본문을 수집해 "이 출처가 우리/경쟁사를 다루나"를 실측.
 * 결과는 results/citation_pages.json 에 가벼운 플래그로 캐시(본문 통째 저장 X).
 *
 *   tsx scripts/scrape-citations.ts --brand example_clinic [--results-dir /path/to/results] [--force]
 *
 * - 기본은 무료 plain fetch (정적 HTML SSR 페이지 대부분 커버). JS·안티봇 사이트는 실패할 수 있음.
 * - 캐시된 URL 은 재수집 안 함(--force 로 강제). lib/citations/index.ts 가 이 플래그를 proxy 와 OR.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { finalCitationsForRawResponse } from "../lib/citations/source-observations";

// tsx 는 .env 자동 로드 안 함 — dashboard/.env.local 직접 주입 (ANTHROPIC_API_KEY/SUPABASE).
(function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fsSync.existsSync(p)) return;
  for (const line of fsSync.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
})();

import { getCompetitors } from "../lib/brands/competitors";
import { getBrandSettings } from "../lib/brands/settings";
import {
  extractSignals,
  heuristicForm,
  classifyWithLLM,
  classifyWithLLMBatch,
  llmAvailable,
  BATCH_SIZE,
  BATCH_RETRY_CONFIDENCE,
  type ClassifyInput,
  type Classification,
  type Signals,
  type Subject,
  type FormKey,
} from "../lib/citations/page-classifier";
import { sourceAffiliation } from "../lib/citations/source-affiliation";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

interface Args {
  brand: string;
  resultsDir?: string;
  force?: boolean;
  limit?: number;
  concurrency: number;
  noLlm?: boolean;
  report?: boolean;
}

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const out: Partial<Args> = { concurrency: 6 };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--brand") out.brand = a[++i];
    else if (a[i] === "--results-dir") out.resultsDir = a[++i];
    else if (a[i] === "--force") out.force = true;
    else if (a[i] === "--no-llm") out.noLlm = true;
    else if (a[i] === "--report") out.report = true;
    else if (a[i] === "--limit") out.limit = Number(a[++i]);
    else if (a[i] === "--concurrency") out.concurrency = Number(a[++i]);
  }
  if (!out.brand) {
    console.error("usage: scrape-citations --brand <slug> [--results-dir DIR] [--force] [--no-llm] [--report] [--limit N] [--concurrency 6]");
    process.exit(2);
  }
  return out as Args;
}

async function readJsonSafe<T = unknown>(p: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(p, "utf8")) as T;
  } catch {
    return null;
  }
}

function collectString(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectString);
  if (value && typeof value === "object") return Object.values(value).flatMap(collectString);
  return [];
}

function canonical(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const k of Array.from(u.searchParams.keys())) {
      if (k.toLowerCase().startsWith("utm_") || ["fbclid", "gclid", "yclid"].includes(k.toLowerCase()))
        u.searchParams.delete(k);
    }
    u.hash = "";
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function mentions(text: string, keywords: string[]): { hit: boolean; matched: string[] } {
  const t = text.toLowerCase();
  const matched = keywords
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length >= 2 && t.includes(k));
  return { hit: matched.length > 0, matched: Array.from(new Set(matched)).slice(0, 6) };
}

// 경쟁사 매칭 전 우리 브랜드명 제거 — 부분문자열 충돌(닥터케이 ⊂ 예시병원케이) 차단.
function stripKeywords(text: string, keywords: string[]): string {
  let t = text.toLowerCase();
  const sorted = keywords
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const kw of sorted) t = t.split(kw).join(" ");
  return t;
}

async function fetchText(url: string): Promise<{ ok: boolean; status?: number; text?: string; html?: string; error?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, "accept-language": "ko,en;q=0.8" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const ctype = res.headers.get("content-type") || "";
    if (!ctype.includes("html") && !ctype.includes("text")) {
      return { ok: false, status: res.status, error: `non-html (${ctype.split(";")[0]})` };
    }
    const html = (await res.text()).slice(0, 200000);
    return { ok: res.ok, status: res.status, html, text: htmlToText(html).slice(0, 12000) };
  } catch (e) {
    return { ok: false, error: (e as Error).name === "AbortError" ? "timeout" : (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

async function pool<T, R>(items: T[], n: number, worker: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const ret: R[] = [];
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        ret[i] = await worker(items[i], i);
      }
    }),
  );
  return ret;
}

interface PageFlag {
  ok: boolean;
  status?: number;
  // 기존 substring 플래그(하위호환 — lib/citations/index.ts 폴백용)
  aboutOurs?: boolean;
  aboutCompetitor?: boolean;
  matchedOurs?: string[];
  matchedCompetitor?: string[];
  textLen?: number;
  error?: string;
  // 고도화 분류 — rule(등록 도메인·키워드 확정, fetch/LLM 생략) > llm > heuristic
  subject?: Subject;
  subjectCompetitor?: string | null;
  subjectConfidence?: number;
  form?: { key: FormKey; label: string };
  classifiedBy?: "llm" | "heuristic" | "rule";
  // 이 URL이 응답에서 어떻게 관측됐나 — 최종 인용 vs 검색 후보 (인용이 우선)
  stage?: "final_citation" | "search_result";
}

const EMPTY_SIGNALS: Signals = {
  title: "",
  h1: "",
  ogType: "",
  ogTitle: "",
  metaDesc: "",
  schemaTypes: [],
  productName: "",
};

async function main() {
  const args = parseArgs();
  // resultsDir 후보 — repo 루트 + dashboard 번들 (capture-snapshot 과 동일 규칙)
  const candidates = args.resultsDir
    ? [path.resolve(args.resultsDir)]
    : [
        path.resolve(__dirname, "..", "..", "brands", args.brand, "results"),
        path.resolve(__dirname, "..", "brands", args.brand, "results"),
      ];
  const dirs: string[] = [];
  for (const c of candidates) {
    try {
      if ((await fs.stat(c)).isDirectory()) dirs.push(c);
    } catch {
      /* skip */
    }
  }
  if (dirs.length === 0) {
    console.error(`brand results not found: ${args.brand}`);
    process.exit(1);
  }
  const primary = dirs[0];

  // brand_config → 자사 키워드
  const cfg =
    (await readJsonSafe<Record<string, unknown>>(path.join(primary, "..", "brand_config.json"))) || {};
  const liveBrandSettings = await getBrandSettings(args.brand);
  const brandKeywords = Array.from(new Set([
    ...collectString(cfg.brand_name),
    ...collectString(cfg.brand_name_en),
    ...collectString(cfg.brand_keywords),
    ...liveBrandSettings.brand_keywords,
  ]));
  // 경쟁사는 라이브(Supabase 정본) 사용 — env 미설정 시 파일 폴백.
  const liveComps = await getCompetitors(args.brand);
  const competitorGroups: { name: string; aliases: Set<string> }[] = [];
  for (const competitor of liveComps) {
    const aliases = new Set([competitor.name, ...competitor.keywords].map((value) => value.trim()).filter(Boolean));
    const tokens = new Set(Array.from(aliases, (value) => value.toLowerCase()));
    const existing = competitorGroups.find((group) =>
      Array.from(group.aliases).some((value) => tokens.has(value.toLowerCase())),
    );
    if (existing) {
      for (const alias of aliases) existing.aliases.add(alias);
    } else {
      competitorGroups.push({ name: competitor.name, aliases });
    }
  }
  const competitorNames = competitorGroups.map((group) => group.name);
  const competitorKeywords = competitorGroups.flatMap((group) => Array.from(group.aliases));
  const useLlm = !args.noLlm && llmAvailable();

  // URL 수집 — runs/<run_id>/responses.jsonl(전체 엔진 + 검색 후보) 우선,
  // 없으면 레거시 raw_responses.json(최종 인용만) 폴백.
  type RawRow = {
    observation_contract_version?: string;
    source_observations?: { url?: string; title?: string; stage?: string }[];
    citations?: { url?: string; title?: string }[];
    status?: string;
  };
  let rows: RawRow[] = [];
  const meta = await readJsonSafe<{ run_id?: string }>(path.join(primary, "audit_metadata.json"));
  if (meta?.run_id) {
    try {
      const jsonl = await fs.readFile(path.join(primary, "runs", meta.run_id, "responses.jsonl"), "utf8");
      rows = jsonl
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => { try { return JSON.parse(line) as RawRow; } catch { return null; } })
        .filter((r): r is RawRow => r !== null);
    } catch { /* 폴백으로 */ }
  }
  if (rows.length === 0) {
    const raw = await readJsonSafe<RawRow[]>(path.join(primary, "raw_responses.json"));
    if (!Array.isArray(raw)) {
      console.error("responses.jsonl / raw_responses.json 없음");
      process.exit(1);
    }
    rows = raw;
  }
  // canonical URL → stage (final_citation 이 search_result 보다 우선)
  const urlStage = new Map<string, "final_citation" | "search_result">();
  for (const r of rows) {
    if (r.status && r.status !== "success") continue;
    for (const c of finalCitationsForRawResponse(r)) {
      const u = canonical(c.url);
      if (/^https?:\/\//.test(u)) urlStage.set(u, "final_citation");
    }
    for (const o of r.source_observations ?? []) {
      if (String(o.stage ?? "").trim() !== "search_result") continue;
      const u = canonical(String(o.url ?? ""));
      if (/^https?:\/\//.test(u) && !urlStage.has(u)) urlStage.set(u, "search_result");
    }
  }
  let urls = Array.from(urlStage.keys());
  if (args.limit) urls = urls.slice(0, args.limit);

  // 기존 캐시
  const cachePath = path.join(primary, "citation_pages.json");
  const cache = (await readJsonSafe<{ pages?: Record<string, PageFlag> }>(cachePath))?.pages || {};
  // 체크포인트에서 heuristic 으로만 기록된(LLM 분류 전 중단) 항목은 다시 처리 대상에 넣는다.
  const todo = args.force
    ? urls
    : urls.filter((u) => !cache[u] || (cache[u] as unknown as { pendingLlm?: boolean }).pendingLlm);
  // 캐시된 URL 도 stage 는 최신으로 (검색 후보였다가 이번에 인용됐으면 승격)
  for (const u of urls) {
    const entry = cache[u];
    const stage = urlStage.get(u);
    if (!entry || !stage) continue;
    if (stage === "final_citation" || !entry.stage) entry.stage = stage;
  }

  // 0단: 규칙 확정 — 등록 도메인·호스트 키워드(sourceAffiliation 정본)로 자사/경쟁사
  // 확정이면 fetch·LLM 생략. LLM 보다 정확하고 비용 0.
  const hostOf = (u: string): string => {
    try {
      return new URL(u.includes("://") ? u : `https://${u}`).hostname
        .toLowerCase()
        .replace(/^(www|m)\./, "");
    } catch {
      return "";
    }
  };
  const ownedHosts = Array.from(new Set([
    ...collectString(cfg.url),
    ...collectString(cfg.domains),
    ...collectString(cfg.official_domains),
    liveBrandSettings.brand_url ?? "",
    ...(liveBrandSettings.domains ?? []),
  ].map(hostOf).filter(Boolean)));
  const competitorHostGroups = liveComps.map((c) => ({
    name: c.name,
    hosts: (c.domains ?? []).map(hostOf).filter(Boolean),
  }));
  const affiliationProfile = {
    ownedHosts,
    brandKeywords,
    competitorHosts: competitorHostGroups.flatMap((g) => g.hosts),
    competitorKeywords,
  };

  const fetchTodo: string[] = [];
  let ruleResolved = 0;
  for (const url of todo) {
    const host = hostOf(url);
    const aff = sourceAffiliation(host, affiliationProfile);
    if (aff === "third_party") {
      fetchTodo.push(url);
      continue;
    }
    const compName =
      aff === "competitor"
        ? competitorHostGroups.find((g) => g.hosts.some((d) => host === d || host.endsWith("." + d)))?.name ?? null
        : null;
    cache[url] = {
      ok: true,
      aboutOurs: aff === "owned",
      aboutCompetitor: aff === "competitor",
      matchedOurs: [],
      matchedCompetitor: [],
      textLen: 0,
      subject: aff === "owned" ? "ours" : "competitor",
      subjectCompetitor: compName,
      subjectConfidence: 0.95,
      form: heuristicForm(EMPTY_SIGNALS, url, "", aff === "owned" ? "official" : ""),
      classifiedBy: "rule",
      stage: urlStage.get(url),
    };
    ruleResolved++;
  }

  const stageCounts = { cited: 0, candidate: 0 };
  for (const s of urlStage.values()) s === "final_citation" ? stageCounts.cited++ : stageCounts.candidate++;
  console.log(`brand=${args.brand} 고유URL=${urls.length} (인용 ${stageCounts.cited} + 검색후보 ${stageCounts.candidate}) 캐시=${Object.keys(cache).length}`);
  console.log(`규칙 확정=${ruleResolved} · 수집 대상=${fetchTodo.length} · 자사 ${brandKeywords.length}개 / 경쟁사 ${competitorNames.length}개 · LLM 분류: ${useLlm ? "ON (haiku·배치)" : args.noLlm ? "OFF (--no-llm)" : "OFF (ANTHROPIC_API_KEY 없음)"}`);

  const reportRows: { url: string; heur: string; llm: string }[] = [];

  // 1단(캐시)은 todo 필터로 처리 완료. 2단: 스크랩 — LLM 은 이후 배치로 분리.
  interface Pending {
    url: string;
    status?: number;
    title: string;
    signals: Signals;
    text: string;
    o: { hit: boolean; matched: string[] };
    c: { hit: boolean; matched: string[] };
    matchedCompetitorName: string | null;
    heur: { key: FormKey; label: string };
  }
  const pending: Pending[] = [];
  let ok = ruleResolved;
  let failed = 0;
  // 중단(메모리 부족·네트워크) 시 지금까지의 성과를 잃지 않도록 주기적으로 캐시를 기록한다.
  // 분류 전 fetch 결과는 heuristic 으로 우선 기록되고, 분류가 끝난 항목은 finalize 가 덮어쓴다.
  const checkpoint = async (label: string) => {
    for (const p of pending) {
      if (!cache[p.url]) {
        cache[p.url] = {
          ok: true, status: p.status, title: p.title, stage: urlStage.get(p.url),
          mentionsOwned: p.o.hit, mentionsCompetitor: p.c.hit,
          subject: p.o.hit ? "ours" : p.c.hit ? "competitor" : "neutral",
          subjectCompetitor: p.c.hit ? p.matchedCompetitorName : null,
          subjectConfidence: 0, form: p.heur.key, classifiedBy: "heuristic", pendingLlm: true,
        } as unknown as PageFlag;
      }
    }
    const snap = JSON.stringify({ fetchedAt: new Date().toISOString(), stats: { total: urls.length, ok, failed, checkpoint: label }, pages: cache });
    await fs.writeFile(cachePath, snap, "utf8");
  };
  await pool(fetchTodo, args.concurrency, async (url, i) => {
    const r = await fetchText(url);
    if (r.ok && r.text && r.html) {
      const signals = extractSignals(r.html);
      const title = signals.title || signals.ogTitle;
      // substring 플래그(하위호환 + 그라운딩 가드 + LLM 폴백)
      const o = mentions(r.text, brandKeywords);
      const competitorText = stripKeywords(r.text, brandKeywords);
      const c = mentions(competitorText, competitorKeywords);
      const matchedCompetitor = competitorGroups
        .map((group) => {
          const match = mentions(competitorText, Array.from(group.aliases));
          return { name: group.name, matched: match.matched };
        })
        .filter((group) => group.matched.length > 0)
        .sort((a, b) => b.matched.length - a.matched.length || b.matched.join("").length - a.matched.join("").length)[0];
      pending.push({
        url,
        status: r.status,
        title,
        signals,
        // 메모리: 페이지 전문을 전부 들고 있으면 1만 URL 규모에서 프로세스가 죽는다. LLM 발췌 상한만 보관.
        text: r.text.slice(0, 6000),
        o,
        c,
        matchedCompetitorName: matchedCompetitor?.name ?? null,
        heur: heuristicForm(signals, url, title, ""),
      });
      ok++;
    } else {
      cache[url] = { ok: false, status: r.status, error: r.error, stage: urlStage.get(url) };
      failed++;
    }
    if ((i + 1) % 20 === 0) console.log(`  ...스크랩 ${i + 1}/${fetchTodo.length}`);
    if ((i + 1) % 500 === 0) await checkpoint(`scrape ${i + 1}`);
    return null;
  });
  await checkpoint("scrape done");

  // 3단: 분류 — 배치(BATCH_SIZE개/콜, 시스템 프롬프트 공유)로 비용 절감,
  // 저신뢰 항목만 단건 재분류. LLM off 면 휴리스틱 폴백.
  const ctx = {
    ourNames: brandKeywords,
    competitors: competitorNames,
    productCategory: collectString(cfg.product_category)[0] || "",
  };
  const toInput = (p: Pending): ClassifyInput => ({
    url: p.url,
    title: p.title,
    signals: p.signals,
    bodyExcerpt: p.text,
  });
  const finalize = (p: Pending, cls: Classification | null) => {
    let subject: Subject;
    let subjectCompetitor: string | null;
    let subjectConfidence: number;
    let form = p.heur;
    let classifiedBy: "llm" | "heuristic" = "heuristic";
    if (cls) {
      subject = cls.subject;
      subjectCompetitor = cls.competitor;
      subjectConfidence = cls.confidence;
      form = cls.form;
      classifiedBy = "llm";
      // 그라운딩 가드 — LLM이 '자사/경쟁사'라 판정해도, 페이지 본문에 해당 브랜드명이
      // 실제로 등장하지 않으면(=같은 카테고리 유사 제품을 보고 환각) 중립으로 강등한다.
      if (subject === "ours" && !p.o.hit) {
        subject = "neutral";
        subjectCompetitor = null;
      } else if (subject === "competitor" && !p.c.hit) {
        subject = "neutral";
        subjectCompetitor = null;
      }
    } else {
      subject = p.o.hit ? "ours" : p.c.hit ? "competitor" : "neutral";
      subjectCompetitor = subject === "competitor" ? p.matchedCompetitorName : null;
      subjectConfidence = 0.5;
    }
    cache[p.url] = {
      ok: true,
      status: p.status,
      aboutOurs: p.o.hit,
      aboutCompetitor: p.c.hit,
      matchedOurs: p.o.matched,
      matchedCompetitor: p.c.matched,
      textLen: p.text.length,
      subject,
      subjectCompetitor,
      subjectConfidence,
      form,
      classifiedBy,
      stage: urlStage.get(p.url),
    };
    if (args.report) {
      reportRows.push({
        url: p.url,
        heur: `${p.o.hit ? "ours" : p.c.hit ? "comp" : "neut"}|${p.heur.label}`,
        llm: cls ? `${cls.subject}|${cls.form.label}${cls.competitor ? `(${cls.competitor})` : ""}` : "—",
      });
    }
  };

  if (useLlm && pending.length) {
    // 배치를 병렬(--concurrency)로 돌린다 — 순차 호출은 8천 건에 1.5시간(분당 ~90건)이 걸렸다.
    const chunks: Pending[][] = [];
    for (let i = 0; i < pending.length; i += BATCH_SIZE) chunks.push(pending.slice(i, i + BATCH_SIZE));
    let doneItems = 0;
    let sinceCheckpoint = 0;
    await pool(chunks, Math.max(1, args.concurrency), async (chunk) => {
      const results = await classifyWithLLMBatch(chunk.map(toInput), ctx);
      await Promise.all(
        chunk.map(async (p, j) => {
          let cls = results[j];
          if (!cls || cls.confidence < BATCH_RETRY_CONFIDENCE) {
            // 배치 실패/저신뢰 → 단건 재분류 (그래도 실패면 배치 결과 or 휴리스틱)
            cls = (await classifyWithLLM(toInput(p), ctx)) ?? cls;
          }
          finalize(p, cls);
        }),
      );
      doneItems += chunk.length;
      sinceCheckpoint += chunk.length;
      if (doneItems % 100 < chunk.length) console.log(`  ...분류 ${doneItems}/${pending.length}`);
      if (sinceCheckpoint >= 200) {
        sinceCheckpoint = 0;
        await checkpoint(`classify ${doneItems}`);
      }
      return null;
    });
  } else {
    for (const p of pending) finalize(p, null);
  }

  if (args.report && reportRows.length) {
    console.log("\n=== 휴리스틱 vs LLM (스폿체크) ===");
    for (const row of reportRows.slice(0, 50)) {
      console.log(`  [${row.heur}] → [${row.llm}]  ${row.url.slice(0, 60)}`);
    }
  }

  const out = JSON.stringify(
    { fetchedAt: new Date().toISOString(), stats: { total: urls.length, ok, failed }, pages: cache },
    null,
    2,
  );
  for (const d of dirs) {
    await fs.writeFile(path.join(d, "citation_pages.json"), out, "utf8");
  }
  const all = Object.values(cache);
  const okTotal = all.filter((p) => p.ok).length;
  const subj = (s: Subject) => all.filter((p) => p.subject === s).length;
  const llmCnt = all.filter((p) => p.classifiedBy === "llm").length;
  console.log(`완료: 신규 성공 ${ok} / 실패 ${failed}`);
  console.log(`캐시 전체: 본문확보 ${okTotal}/${urls.length} · 분류 LLM ${llmCnt}/${okTotal}`);
  console.log(`주체: 우리 ${subj("ours")} / 경쟁 ${subj("competitor")} / 중립 ${subj("neutral")}`);
  console.log(`저장: ${dirs.map((d) => path.join(d, "citation_pages.json")).join("\n      ")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
