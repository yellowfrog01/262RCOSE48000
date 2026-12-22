import path from "node:path";
import fs from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { supabaseEnabled, getServiceClient } from "../supabase";

// Deprecated after DATA_BACKEND=db transition: latest.json.gz bundle reads are files-mode
// fallback only. New operations must use audit_runs/run_metrics/report_files; remove in Phase 7.

const DEFAULT_PREFIX = "brands";
const DEFAULT_BUCKET = "aieo-artifacts";

export type ArtifactStamp = { mtimeMs: number; size: number };

type ArtifactBundleFile = {
  text: string;
  contentType?: string;
  size: number;
  mtimeMs: number;
};

type ArtifactBundle = {
  version: 1;
  brand: string;
  generatedAt: string;
  files: Record<string, ArtifactBundleFile>;
};

const bundleCache = new Map<string, Promise<ArtifactBundle | null>>();

export function artifactBucketName(): string | null {
  const bucket = (
    process.env.SUPABASE_ARTIFACT_BUCKET ||
    process.env.SUPABASE_STORAGE_BUCKET ||
    DEFAULT_BUCKET
  ).trim();
  return bucket || null;
}

export function artifactStorageEnabled(): boolean {
  return supabaseEnabled() && Boolean(artifactBucketName());
}

export function artifactPrefixRoot(): string {
  return (process.env.SUPABASE_ARTIFACT_PREFIX || DEFAULT_PREFIX)
    .trim()
    .replace(/^\/+|\/+$/g, "") || DEFAULT_PREFIX;
}

export function toArtifactKey(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+/g, "/");
  const root = `${artifactPrefixRoot()}/`;
  const rootIdx = normalized.indexOf(`/${root}`);
  if (rootIdx >= 0) return normalized.slice(rootIdx + 1);
  if (normalized.startsWith(root)) return normalized;
  return normalized.replace(/^\/+/, "");
}

function storage() {
  const bucket = artifactBucketName();
  if (!bucket) throw new Error("SUPABASE_ARTIFACT_BUCKET is not set");
  return getServiceClient().storage.from(bucket);
}

function brandFromArtifactKey(key: string): string | null {
  const root = artifactPrefixRoot();
  const parts = key.split("/").filter(Boolean);
  const rootParts = root.split("/").filter(Boolean);
  if (parts.length <= rootParts.length) return null;
  for (let i = 0; i < rootParts.length; i++) {
    if (parts[i] !== rootParts[i]) return null;
  }
  return parts[rootParts.length] || null;
}

function bundleKey(brand: string): string {
  return path.posix.join(artifactPrefixRoot(), brand, "artifacts", "latest.json.gz");
}

async function loadBundleForBrand(brand: string): Promise<ArtifactBundle | null> {
  if (!artifactStorageEnabled()) return null;
  const cached = bundleCache.get(brand);
  if (cached) return cached;

  const promise = (async () => {
    const { data, error } = await storage().download(bundleKey(brand));
    if (error || !data) return null;
    const raw = Buffer.from(await data.arrayBuffer());
    const text = gunzipSync(raw).toString("utf8");
    const parsed = JSON.parse(text) as ArtifactBundle;
    if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== "object") {
      return null;
    }
    return parsed;
  })().catch(() => null);

  bundleCache.set(brand, promise);
  return promise;
}

async function bundleForKey(key: string): Promise<ArtifactBundle | null> {
  const brand = brandFromArtifactKey(key);
  return brand ? loadBundleForBrand(brand) : null;
}

async function bundledFile(key: string): Promise<ArtifactBundleFile | null> {
  const bundle = await bundleForKey(key);
  return bundle?.files?.[key] ?? null;
}

export async function readArtifactText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    // fall through to Supabase Storage
  }

  if (!artifactStorageEnabled()) return null;
  const key = toArtifactKey(filePath);
  const bundled = await bundledFile(key);
  if (bundled) return bundled.text;

  const { data, error } = await storage().download(key);
  if (error || !data) return null;
  return data.text();
}

export async function artifactFileStamp(filePath: string): Promise<ArtifactStamp | null> {
  try {
    const stat = await fs.stat(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    // fall through to Supabase Storage
  }

  if (!artifactStorageEnabled()) return null;
  const key = toArtifactKey(filePath);
  const bundled = await bundledFile(key);
  if (bundled) return { mtimeMs: bundled.mtimeMs, size: bundled.size };

  const dir = path.posix.dirname(key);
  const name = path.posix.basename(key);
  const { data, error } = await storage().list(dir === "." ? "" : dir, {
    limit: 1000,
    search: name,
  });
  if (error || !data) return null;
  const item = data.find((x) => x.name === name);
  if (!item) return null;
  const meta = (item as unknown as { metadata?: { size?: number }; updated_at?: string; created_at?: string });
  const mtime = Date.parse(meta.updated_at || meta.created_at || "");
  return {
    mtimeMs: Number.isFinite(mtime) ? mtime : 0,
    size: Number(meta.metadata?.size || 0),
  };
}

export async function artifactFileExists(filePath: string): Promise<boolean> {
  return Boolean(await artifactFileStamp(filePath));
}

export async function artifactDirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    // fall through to Supabase Storage
  }

  if (!artifactStorageEnabled()) return false;
  const key = toArtifactKey(dirPath).replace(/\/+$/g, "");
  const bundle = await bundleForKey(key);
  if (bundle && Object.keys(bundle.files).some((fileKey) => fileKey.startsWith(`${key}/`))) {
    return true;
  }

  const { data, error } = await storage().list(key, { limit: 1 });
  return !error && Boolean(data?.length);
}

export async function listArtifactDirNames(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    // fall through to Supabase Storage
  }

  if (!artifactStorageEnabled()) return [];
  const key = toArtifactKey(dirPath).replace(/\/+$/g, "");
  const bundle = await bundleForKey(key);
  if (bundle) {
    const prefix = key ? `${key}/` : "";
    const names = new Set<string>();
    for (const fileKey of Object.keys(bundle.files)) {
      if (!fileKey.startsWith(prefix)) continue;
      const rest = fileKey.slice(prefix.length);
      const next = rest.split("/")[0];
      if (next && next !== rest) names.add(next);
    }
    if (names.size) return Array.from(names).sort();
  }

  const { data, error } = await storage().list(key, { limit: 1000 });
  if (error || !data) return [];
  return data
    .filter((entry) => !entry.name.includes("."))
    .map((entry) => entry.name)
    .filter(Boolean);
}

export async function listArtifactBrands(): Promise<string[]> {
  if (!artifactStorageEnabled()) return [];
  const root = artifactPrefixRoot();
  const { data, error } = await storage().list(root, { limit: 1000 });
  if (error || !data) return [];
  const out: string[] = [];
  for (const entry of data) {
    const slug = entry.name;
    if (!slug) continue;
    if (await artifactDirExists(path.posix.join(root, slug, "results", "dashboard"))) {
      out.push(slug);
    }
  }
  return out;
}
