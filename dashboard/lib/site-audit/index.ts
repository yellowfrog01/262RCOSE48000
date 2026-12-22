import path from "node:path";
import fs from "node:fs/promises";
import { readArtifactText } from "../runs/artifacts";
import { brandsRoots, isValidSlug } from "../paths";
import {
  BlogAuditSchema,
  MapAuditSchema,
  SiteAuditStatusSchema,
  TechAuditSchema,
  type BlogAuditReport,
  type MapAuditReport,
  type SiteAuditStatus,
  type TechAuditReport,
} from "./contracts";
import { evaluateTechAudit } from "./judge-tech";
import { evaluateBlogAudit } from "./judge-blog";

// 수집기 산출물 위치: brands/<slug>/tech_audit|blog_audit/<kind>_<stamp>.json
// stamp는 날짜형(2026-07-04)과 런타임형(20260712-150830-383812)이 혼재하므로
// 숫자만 뽑아 zero-pad한 키로 최신본을 고른다.

type AuditKind = "tech_audit" | "blog_audit" | "map_audit";

function stampKey(name: string): string {
  return name.replace(/\D/g, "").padEnd(20, "0");
}

async function latestAuditFile(brand: string, kind: AuditKind): Promise<string | null> {
  if (!isValidSlug(brand)) return null;
  let best: { key: string; path: string } | null = null;
  for (const root of brandsRoots()) {
    const dir = path.join(root, brand, kind);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith(`${kind}_`) || !name.endsWith(".json")) continue;
      const key = stampKey(name);
      if (!best || key > best.key) best = { key, path: path.join(dir, name) };
    }
  }
  return best?.path ?? null;
}

async function readAuditJson(filePath: string): Promise<unknown | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    console.error(`[site-audit] failed to read ${filePath}`, error);
    return null;
  }
}

/**
 * 배포(DB) 모드 폴백 — 로컬 brands/ 파일이 없으면 Supabase Storage의 고정 키
 * brands/<slug>/<kind>/latest.json 을 읽는다 (scripts/site-audit-sync.ts 가 업로드).
 */
async function readStorageAuditJson(brand: string, kind: AuditKind): Promise<unknown | null> {
  if (!isValidSlug(brand)) return null;
  const key = path.posix.join("brands", brand, kind, "latest.json");
  const text = await readArtifactText(key);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error(`[site-audit] invalid JSON in storage: ${key}`, error);
    return null;
  }
}

async function loadAuditJson(brand: string, kind: AuditKind): Promise<unknown | null> {
  const filePath = await latestAuditFile(brand, kind);
  if (filePath) {
    const raw = await readAuditJson(filePath);
    if (raw !== null) return raw;
  }
  return readStorageAuditJson(brand, kind);
}

export async function loadTechAuditReport(brand: string): Promise<TechAuditReport | null> {
  const raw = await loadAuditJson(brand, "tech_audit");
  if (raw === null) return null;
  const parsed = TechAuditSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(`[site-audit] invalid tech audit schema (${brand})`, parsed.error.message);
    return null;
  }
  return evaluateTechAudit(parsed.data);
}

export async function loadBlogAuditReport(brand: string): Promise<BlogAuditReport | null> {
  const raw = await loadAuditJson(brand, "blog_audit");
  if (raw === null) return null;
  const parsed = BlogAuditSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(`[site-audit] invalid blog audit schema (${brand})`, parsed.error.message);
    return null;
  }
  return evaluateBlogAudit(parsed.data);
}

/**
 * 지도 정보 점검 결과(map_audit/collect.py, scripts/site-audit-sync.ts 가 Storage 로 올린다).
 * 없거나 깨졌으면 null — 수정 목록에서 지도 항목만 빠지고 나머지는 그대로다.
 */
export async function loadMapAuditReport(brand: string): Promise<MapAuditReport | null> {
  try {
    const raw = await loadAuditJson(brand, "map_audit");
    if (raw === null) return null;
    const parsed = MapAuditSchema.safeParse(raw);
    if (!parsed.success) {
      console.error(`[site-audit] invalid map audit schema (${brand})`, parsed.error.message);
      return null;
    }
    return parsed.data;
  } catch (error) {
    console.error(`[site-audit] map audit unavailable (${brand})`, error);
    return null;
  }
}

/**
 * 마지막 사이트 진단의 상태(ops/site_cycle.py 가 남긴 site_audit_status.json).
 * null = 한 번도 못 돌았거나 상태 파일이 없거나 깨짐. null·unknown·needs_check 는 모두
 * "확인 못 함"이며, 진단 리포트가 없다고 문제 0건으로 해석하면 안 된다.
 */
export async function loadSiteAuditStatus(brand: string): Promise<SiteAuditStatus | null> {
  if (!isValidSlug(brand)) return null;
  let raw: string | null = null;
  for (const root of brandsRoots()) {
    try {
      raw = await fs.readFile(path.join(root, brand, "site_audit_status.json"), "utf8");
      break;
    } catch {
      // 다음 루트
    }
  }
  if (raw === null) raw = await readArtifactText(path.posix.join("brands", brand, "site_audit_status.json"));
  if (!raw) return null;
  try {
    const parsed = SiteAuditStatusSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    console.error(`[site-audit] invalid status schema (${brand})`, parsed.error.message);
  } catch (error) {
    console.error(`[site-audit] invalid status JSON (${brand})`, error);
  }
  return null;
}
