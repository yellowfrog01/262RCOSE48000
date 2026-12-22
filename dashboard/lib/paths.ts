import path from "node:path";
import fs from "node:fs/promises";
import { artifactDirExists, artifactFileStamp } from "./runs/artifacts";

const SLUG_RE = /^[a-z0-9_-]+$/i;

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug) && slug.length > 0 && slug.length < 64;
}

export function brandsRoots(): string[] {
  const cwd = process.cwd();
  // 클라이언트 전용 스코핑: GEO_BRANDS_DIR 가 설정되면 그 경로만 노출
  // (해당 디렉터리에 브랜드 1개만 두면 홈이 자동으로 그 브랜드로 redirect → 다른 고객 데이터 비노출).
  if (process.env.GEO_BRANDS_DIR) {
    return [path.resolve(process.env.GEO_BRANDS_DIR)];
  }
  // CLINIC_DATA_DIR: 병원 작업 폴더 루트(Python common/paths.py 와 같은 변수).
  if (process.env.CLINIC_DATA_DIR?.trim()) {
    return [path.resolve(process.env.CLINIC_DATA_DIR.trim())];
  }
  const roots = [
    path.join(cwd, "..", "brands"),
    path.join(cwd, "brands"),
  ].filter((p): p is string => Boolean(p));
  return Array.from(new Set(roots));
}

export async function brandDir(slug: string): Promise<string | null> {
  if (!isValidSlug(slug)) return null;
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "results", "dashboard");
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch {
      // continue
    }
  }
  const remoteCandidate = path.posix.join("brands", slug, "results", "dashboard");
  if (await artifactDirExists(remoteCandidate)) return remoteCandidate;
  return null;
}

const TS_RE = /^\d{8}-\d{6}$/;

export function isValidTimestamp(ts: string): boolean {
  return TS_RE.test(ts);
}

/**
 * 시점 이동용 — brands/<slug>/results/history/<timestamp>/dashboard/ 경로 반환.
 */
export async function brandSnapshotDir(
  slug: string,
  timestamp: string,
): Promise<string | null> {
  if (!isValidSlug(slug) || !isValidTimestamp(timestamp)) return null;
  for (const root of brandsRoots()) {
    const candidate = path.join(
      root, slug, "results", "history", timestamp, "dashboard",
    );
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch {
      // continue
    }
  }
  const remoteCandidate = path.posix.join(
    "brands", slug, "results", "history", timestamp, "dashboard",
  );
  if (await artifactDirExists(remoteCandidate)) return remoteCandidate;
  return null;
}

export async function fileMtime(filePath: string): Promise<number> {
  return (await artifactFileStamp(filePath))?.mtimeMs ?? 0;
}
