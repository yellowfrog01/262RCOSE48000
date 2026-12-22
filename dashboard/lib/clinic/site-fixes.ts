/**
 * 병원 홈페이지 수정 목록(순수 모듈 — 클라이언트에서도 import 한다. DB·서버 모듈 import 금지).
 *
 * - issueKey 는 진단 회차가 바뀌어도 같은 문제면 같다: `tech:<체크 id>` / `blog:<지표 종류>` / `clinic:<항목>`.
 *   지도 점검 항목은 `map:<platform>:<field>`(name·address·phone), 못 찾음 `map:<platform>:missing`,
 *   후보가 여럿 `map:<platform>:ambiguous`. 확인하지 못한 플랫폼(no_key·error·budget·no_reference)은 항목을 만들지도,
 *   기존 항목을 닫지도 않는다. URL·쿼리·진단 문장은 키에 넣지 않는다. 여러 페이지에서 걸린 같은 체크는 한 항목으로 묶고 예시 페이지를 최대 5개 보인다.
 * - 서버 수준 항목(tech)은 홈페이지 진단이 있을 때만 나온다. 블로그만 있는 병원에는 나오지 않는다.
 * - 진단 신호가 없는 병원 항목은 `unverified`(직접 확인 필요)로 보인다 — 문제가 있다고 단정하지 않는다.
 */
import type {
  AuditIssue,
  BlogAuditReport,
  MapAuditReport,
  MapPlace,
  MapPlatform,
  Priority,
  TechAuditReport,
} from "../site-audit/contracts";
import { MAP_CHECKED_STATES, MAP_FIELDS, MAP_PLATFORMS } from "../site-audit/contracts";
import {
  BLOG_FIX_COPY,
  CLINIC_FIX_COPY,
  GENERIC_BLOG_COPY,
  GENERIC_TECH_COPY,
  SECURITY_GROUP_COPY,
  SECURITY_LABELS,
  TECH_FIX_COPY,
  blogCopyKey,
  blogMetricTerm,
  MAP_PLATFORM_LABELS,
  mapFixCopy,
  type FixCopy,
  type MapCopyTopic,
} from "./site-fix-copy";

export type SiteFixStatus = "open" | "done";

export interface SiteFix {
  issueKey: string;
  priority: Priority;
  title: string;
  why: string;
  how: string;
  /** 웹 업체 요청서에 쓰는 작업 문장(업체 작업 항목에만) */
  vendorHow: string;
  forVendor: boolean;
  status: SiteFixStatus;
  /** 걸린 페이지(또는 단어·항목) 예시, 최대 5개 */
  examples: string[];
  affectedCount: number;
  /** 진단 신호가 없어 문제인지 알 수 없는 항목("직접 확인 필요") */
  unverified: boolean;
  /** 이전 진단에 있던 항목이 이번 진단에서 보이지 않아 자동으로 닫힘 */
  autoClosed: boolean;
}

export interface SiteFixRow {
  issue_key: string;
  status: string;
  updated_at: string;
}

export type AuditKind = "tech" | "blog" | "none";

export interface AuditContext {
  ok: boolean;
  checkedAt: string | null;
  /** 마지막 점검이 어떤 종류였나(site_audit_status.kind). 모르면 null. */
  kind?: AuditKind | null;
}

const MAX_EXAMPLES = 5;
const PRIORITY_ORDER: Record<Priority, number> = { P0: 0, P1: 1, P2: 2 };

const KEY_SECURITY = "tech:security";
export const KEY_FACTS = "clinic:facts";
export const KEY_STRUCTURED = "clinic:structured-data";
export const KEY_LINKS = "clinic:content-links";

/** 진단 체크 중 병원 구조화 데이터 항목으로 합치는 것 */
const STRUCTURED_CHECKS = new Set(["jsonld_present", "jsonld_types"]);
const MEDICAL_TYPE = /(Hospital|MedicalClinic|Physician|Dentist|MedicalOrganization|MedicalBusiness|MedicalCenter)/i;

interface Draft {
  key: string;
  priority: Priority;
  copy: FixCopy;
  targets: string[];
  unverified: boolean;
  /** 예시를 주소로 다듬지 않고 그대로 보인다(지도 값 비교 문장) */
  rawExamples?: boolean;
}

function minPriority(a: Priority, b: Priority): Priority {
  return PRIORITY_ORDER[a] <= PRIORITY_ORDER[b] ? a : b;
}

/** 표시용 주소: 쿼리·해시를 떼고 중복을 합친다. */
function displayTarget(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0];
  }
}

function addDraft(map: Map<string, Draft>, draft: Draft): void {
  const existing = map.get(draft.key);
  if (!existing) {
    map.set(draft.key, { ...draft, targets: [...draft.targets] });
    return;
  }
  existing.priority = minPriority(existing.priority, draft.priority);
  existing.unverified = existing.unverified && draft.unverified;
  for (const target of draft.targets) if (!existing.targets.includes(target)) existing.targets.push(target);
}

function techCopyFor(id: string): FixCopy {
  return TECH_FIX_COPY[id] ?? GENERIC_TECH_COPY;
}

function toFix(draft: Draft, status: SiteFixStatus): SiteFix {
  const unique = Array.from(new Set(draft.targets.map(draft.rawExamples ? (t) => t : displayTarget).filter(Boolean)));
  return {
    issueKey: draft.key,
    priority: draft.priority,
    title: draft.copy.title,
    why: draft.copy.why,
    how: draft.copy.how,
    vendorHow: draft.copy.vendorHow ?? draft.copy.how,
    forVendor: draft.copy.forVendor,
    status,
    examples: unique.slice(0, MAX_EXAMPLES),
    affectedCount: unique.length,
    unverified: draft.unverified,
    autoClosed: false,
  };
}

// ── 지도 정보 점검 ──────────────────────────────────────────────────

const MAP_KEY = /^map:(naver|kakao|google):(name|address|phone|missing|ambiguous)$/;

function parseMapKey(key: string): { platform: MapPlatform; topic: MapCopyTopic } | null {
  const m = MAP_KEY.exec(key);
  return m ? { platform: m[1] as MapPlatform, topic: m[2] as MapCopyTopic } : null;
}

function placeText(place: MapPlace): string {
  const where = place.road_address || place.address;
  return `지도 후보: ${place.place_name ?? "-"}${where ? ` (${where})` : ""}`;
}

function mapDrafts(map: MapAuditReport | null | undefined): Draft[] {
  if (!map) return [];
  const out: Draft[] = [];
  for (const platform of MAP_PLATFORMS) {
    const result = map.platforms[platform];
    if (!result) continue;
    if (result.state === "not_found") {
      out.push({ key: `map:${platform}:missing`, priority: "P1", copy: mapFixCopy(platform, "missing"), targets: [], unverified: true });
    } else if (result.state === "ambiguous") {
      out.push({
        key: `map:${platform}:ambiguous`,
        priority: "P1",
        copy: mapFixCopy(platform, "ambiguous"),
        targets: (result.candidates ?? []).map(placeText),
        unverified: true,
        rawExamples: true,
      });
    } else if (result.state === "ok") {
      for (const finding of map.findings) {
        if (finding.platform !== platform) continue;
        if (finding.verdict !== "wrong" && finding.verdict !== "needs_check") continue;
        const field = (MAP_FIELDS as readonly string[]).includes(finding.field) ? (finding.field as MapCopyTopic) : null;
        if (!field) continue;
        const wrong = finding.verdict === "wrong";
        out.push({
          key: `map:${platform}:${field}`,
          priority: wrong ? "P0" : "P1",
          copy: mapFixCopy(platform, field, wrong),
          targets: [`지도: ${finding.claimed || "-"} / 병원 정보: ${finding.reference || "-"}`],
          unverified: !wrong,
          rawExamples: true,
        });
      }
    }
    // no_key·error·budget·no_reference: 확인하지 못했을 뿐이다 — 항목을 만들지 않는다.
  }
  return out;
}

/** 이번 지도 점검이 이 키를 실제로 확인했는가(자동 닫힘·다시 열림 판단). */
function mapCovers(map: MapAuditReport | null | undefined, key: string): boolean {
  const parsed = parseMapKey(key);
  if (!map || !parsed) return false;
  const result = map.platforms[parsed.platform];
  if (!result) return false;
  if (result.carried) return false; // 지난 점검 결과를 이어받았을 뿐 — 이번에 확인하지 않았다
  if (result.state === "ok") {
    if (parsed.topic === "missing" || parsed.topic === "ambiguous") return true;
    return (result.checked_fields ?? []).includes(parsed.topic);
  }
  if (result.state === "not_found") return parsed.topic === "ambiguous";
  if (result.state === "ambiguous") return parsed.topic === "missing";
  return false;
}

/**
 * 수정 목록 위의 지도 점검 상태 한 줄. 확인한(또는 지난 확인 결과를 이어받은) 플랫폼이 하나도 없으면 null.
 * 이어받은 플랫폼은 "확인 못 함(지난 점검 결과 표시)"으로 구분한다.
 */
export function mapStatusLine(map: MapAuditReport | null | undefined): string | null {
  if (!map) return null;
  const shown = (platform: MapPlatform) => {
    const state = map.platforms[platform]?.state;
    return state ? MAP_CHECKED_STATES.includes(state) : false;
  };
  const carried = (platform: MapPlatform) => shown(platform) && map.platforms[platform]?.carried === true;
  if (!MAP_PLATFORMS.some(shown)) return null;
  const parts = MAP_PLATFORMS.map((p) => {
    const text = carried(p) ? "확인 못 함(지난 점검 결과 표시)" : shown(p) ? "확인" : "확인 못 함";
    return `${MAP_PLATFORM_LABELS[p]} ${text}`;
  });
  return `지도 정보 점검: ${parts.join(" · ")}`;
}

function collect(
  tech: TechAuditReport | null,
  blog: BlogAuditReport | null,
  kind?: AuditKind | null,
  mapReport?: MapAuditReport | null,
): Draft[] {
  const map = new Map<string, Draft>();
  // 블로그만 있는 병원: 점검 종류가 blog 일 때. 종류를 모르면 홈페이지 보고서가 없고 블로그 보고서만 있을 때로 본다.
  // 홈페이지 점검이 실패한 병원(kind=tech)은 블로그만 있는 병원이 아니다.
  const blogOnly = kind === undefined || kind === null ? tech === null && blog !== null : kind === "blog";

  for (const issue of tech?.issues ?? ([] as AuditIssue[])) {
    if (STRUCTURED_CHECKS.has(issue.id)) {
      addDraft(map, {
        key: KEY_STRUCTURED,
        priority: issue.priority,
        copy: CLINIC_FIX_COPY.structured,
        targets: issue.targets,
        unverified: false,
      });
      continue;
    }
    const copy = techCopyFor(issue.id);
    if (copy.skip) continue;
    if (copy.group === "security") {
      addDraft(map, {
        key: KEY_SECURITY,
        priority: "P2",
        copy: SECURITY_GROUP_COPY,
        targets: [SECURITY_LABELS[issue.id] ?? issue.id],
        unverified: false,
      });
      continue;
    }
    addDraft(map, { key: `tech:${issue.id}`, priority: issue.priority, copy, targets: issue.targets, unverified: false });
  }

  for (const issue of blog?.issues ?? ([] as AuditIssue[])) {
    const copy = BLOG_FIX_COPY[blogCopyKey(issue.id)] ?? GENERIC_BLOG_COPY;
    if (copy.skip) continue;
    const term = blogMetricTerm(issue.id);
    addDraft(map, {
      key: `blog:${blogCopyKey(issue.id)}`,
      priority: issue.priority,
      copy,
      targets: term ? [term] : [],
      unverified: false,
    });
  }

  // 병원 항목 — 진단 신호가 있으면 근거 있는 항목으로, 없으면 "직접 확인 필요"로.
  addDraft(map, { key: KEY_FACTS, priority: "P1", copy: CLINIC_FIX_COPY.facts, targets: [], unverified: true });
  addDraft(map, { key: KEY_LINKS, priority: "P2", copy: CLINIC_FIX_COPY.links, targets: [], unverified: true });

  if (!blogOnly && !map.has(KEY_STRUCTURED)) {
    let met = false;
    for (const page of tech?.pages ?? []) {
      for (const finding of page.findings) {
        if (finding.id === "jsonld_types" && MEDICAL_TYPE.test(finding.evidence)) met = true;
      }
    }
    if (!met) {
      addDraft(map, { key: KEY_STRUCTURED, priority: "P2", copy: CLINIC_FIX_COPY.structured, targets: [], unverified: true });
    }
  }

  for (const draft of mapDrafts(mapReport)) addDraft(map, draft);

  return Array.from(map.values());
}

function compareFixes(a: SiteFix, b: SiteFix): number {
  if (a.priority !== b.priority) return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
  if (a.unverified !== b.unverified) return a.unverified ? 1 : -1;
  return a.issueKey < b.issueKey ? -1 : a.issueKey > b.issueKey ? 1 : 0;
}

/**
 * 진단 결과 → 수정 목록. statuses 는 issueKey → "open" | "done".
 * 현재 진단에 없는 항목은 나오지 않는다(자동 닫힘 표시는 computeSiteFixes 가 한다).
 */
export function buildSiteFixList(
  tech: TechAuditReport | null,
  blog: BlogAuditReport | null,
  statuses: Record<string, string>,
  kind?: AuditKind | null,
  map?: MapAuditReport | null,
): SiteFix[] {
  return collect(tech, blog, kind, map)
    .map((draft) => toFix(draft, statuses[draft.key] === "done" ? "done" : "open"))
    .sort(compareFixes);
}

/** 키만으로 문구를 찾을 수 있는 항목(자동 닫힘 표시용). 모르는 키는 null. */
function copyForKey(key: string): FixCopy | null {
  if (key === KEY_SECURITY) return SECURITY_GROUP_COPY;
  if (key === KEY_STRUCTURED) return CLINIC_FIX_COPY.structured;
  if (key === KEY_FACTS) return CLINIC_FIX_COPY.facts;
  if (key === KEY_LINKS) return CLINIC_FIX_COPY.links;
  if (key.startsWith("tech:")) return techCopyFor(key.slice(5));
  if (key.startsWith("blog:")) return BLOG_FIX_COPY[key.slice(5)] ?? GENERIC_BLOG_COPY;
  const mapKey = parseMapKey(key);
  if (mapKey) return mapFixCopy(mapKey.platform, mapKey.topic);
  return null;
}

function laterThan(a: string | null, b: string): boolean {
  if (!a) return false;
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isFinite(x) && Number.isFinite(y) && x > y;
}

/**
 * 저장된 상태와 이번 진단을 합쳐 최종 목록을 만든다.
 * - 진단이 정상(ok)일 때만: 이전에 기록이 있던 항목이 이번에 안 보이면 자동으로 닫힘(done, autoClosed),
 *   직접 완료한 항목이 진단 시각이 완료 시각보다 늦은 진단에서 다시 발견되면 다시 열림.
 * - 진단이 정상이 아니면 아무것도 닫거나 열지 않고 저장된 상태를 그대로 쓴다.
 * - 진단 근거가 없는 항목(unverified)은 다시 열리지 않는다.
 */
export function computeSiteFixes(
  tech: TechAuditReport | null,
  blog: BlogAuditReport | null,
  rows: SiteFixRow[],
  audit: AuditContext,
  map?: MapAuditReport | null,
): SiteFix[] {
  const drafts = collect(tech, blog, audit.kind, map);
  const found = new Set(drafts.map((d) => d.key));
  const stored = new Map(rows.map((row) => [row.issue_key, row]));

  // 이번 점검이 실제로 본 영역만 자동으로 닫거나 다시 연다.
  // 홈페이지 항목(tech:*, 구조화 데이터)은 점검 종류가 tech 이고 홈페이지 보고서가 읽혔을 때만,
  // 블로그 항목(blog:*)은 종류가 blog 이고 블로그 보고서가 읽혔을 때만. checked_at 도 그 종류의 것이다.
  const techCovered = audit.ok && audit.kind === "tech" && tech !== null;
  const blogCovered = audit.ok && audit.kind === "blog" && blog !== null;
  // 지도 항목은 지도 점검 결과가 그 플랫폼·항목을 실제로 확인했을 때만(확인 못 한 플랫폼의 항목은 그대로 둔다).
  const covered = (key: string) =>
    key.startsWith("map:")
      ? mapCovers(map, key)
      : key.startsWith("blog:")
        ? blogCovered
        : key.startsWith("tech:") || key === KEY_STRUCTURED
          ? techCovered
          : false;
  const checkedAtFor = (key: string) => (key.startsWith("map:") ? map?.checked_at ?? null : audit.checkedAt);

  const fixes = drafts.map((draft) => {
    const row = stored.get(draft.key);
    let status: SiteFixStatus = row?.status === "done" ? "done" : "open";
    if (status === "done" && covered(draft.key) && !draft.unverified && row && laterThan(checkedAtFor(draft.key), row.updated_at)) {
      status = "open";
    }
    return toFix(draft, status);
  });

  for (const row of rows) {
    if (found.has(row.issue_key) || !covered(row.issue_key)) continue;
    const copy = copyForKey(row.issue_key);
    if (!copy || copy.skip) continue;
    fixes.push({
      issueKey: row.issue_key,
      priority: "P2",
      title: copy.title,
      why: copy.why,
      how: copy.how,
      vendorHow: copy.vendorHow ?? copy.how,
      forVendor: copy.forVendor,
      status: "done",
      examples: [],
      affectedCount: 0,
      unverified: false,
      autoClosed: true,
    });
  }
  return fixes.sort(compareFixes);
}

export function openCount(fixes: SiteFix[]): number {
  return fixes.filter((fix) => fix.status === "open").length;
}

/** 홈 숫자용: 진단이 근거를 가진 열린 항목만. "직접 확인 필요" 항목은 목록에만 있고 숫자에는 넣지 않는다. */
export function openVerifiedCount(fixes: SiteFix[]): number {
  return fixes.filter((fix) => fix.status === "open" && !fix.unverified).length;
}

function isoDay(value: string | null | undefined): string {
  if (!value) return "";
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "";
}

/** 웹 업체에 그대로 보낼 수 있는 일반 텍스트. 아직 열려 있는 업체 작업 항목만 번호를 붙여 담는다. */
export function renderVendorBrief(
  fixes: SiteFix[],
  clinicName: string,
  meta: { siteUrl?: string | null; checkedAt?: string | null } = {},
): string {
  const items = fixes.filter((fix) => fix.forVendor && fix.status === "open");
  const lines: string[] = [`${clinicName} 홈페이지 수정 요청`];
  if (meta.siteUrl) lines.push(`홈페이지 주소: ${meta.siteUrl}`);
  const day = isoDay(meta.checkedAt);
  if (day) lines.push(`점검일: ${day}`);
  lines.push("");
  if (items.length === 0) {
    lines.push("현재 요청할 항목이 없습니다.");
    return lines.join("\n");
  }
  lines.push("아래 항목을 작업해 주세요.", "");
  items.forEach((fix, index) => {
    lines.push(`${index + 1}. ${fix.title}`);
    lines.push(`   - 작업: ${fix.vendorHow}`);
    if (fix.unverified) lines.push("   - 현재 상태 미확인: 적용 전에 현재 상태를 점검해 주세요.");
    if (fix.examples.length > 0) {
      const more = fix.affectedCount > fix.examples.length ? ` 외 ${fix.affectedCount - fix.examples.length}곳` : "";
      lines.push(`   - 해당 예시: ${fix.examples.join(", ")}${more}`);
    }
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}
