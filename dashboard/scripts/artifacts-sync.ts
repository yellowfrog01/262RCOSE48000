#!/usr/bin/env tsx
/**
 * Local brand artifacts → Supabase Storage.
 *
 * Deprecated after DATA_BACKEND=db transition: 신규 운영에서는 07_publish.py /
 * backfill_runs.py의 run 단위 publish를 사용한다. files 모드 폴백 호환을 위해 유지하며
 * Phase 7에서 제거 예정이다.
 *
 *   tsx scripts/artifacts-sync.ts --upload example_brand
 *   tsx scripts/artifacts-sync.ts --upload all
 *   tsx scripts/artifacts-sync.ts --upload example_brand --individual
 *
 * Required env:
 * - SUPABASE_URL
 * - SUPABASE_SERVICE_ROLE_KEY
 * - SUPABASE_ARTIFACT_BUCKET
 *
 * Optional env:
 * - SUPABASE_ARTIFACT_PREFIX=brands
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { brandsRoots, isValidSlug } from "../lib/paths";
import { getServiceClient, supabaseEnabled } from "../lib/supabase";
import { artifactBucketName, artifactPrefixRoot } from "../lib/runs/artifacts";

function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

type ArtifactBundleFile = {
  text: string;
  contentType: string;
  size: number;
  mtimeMs: number;
};

type ArtifactBundle = {
  version: 1;
  brand: string;
  generatedAt: string;
  files: Record<string, ArtifactBundleFile>;
};

type ArtifactBundleManifest = {
  version: 1;
  brand: string;
  generatedAt: string;
  bundleKey: string;
  fileCount: number;
  artifactBytes: number;
  jsonBytes: number;
  gzipBytes: number;
  files: string[];
};

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

function describeError(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const e = error as {
    name?: string;
    message?: string;
    status?: number;
    statusCode?: number;
    code?: string;
    cause?: unknown;
    originalError?: unknown;
  };
  const parts = [
    e.name,
    e.status ?? e.statusCode,
    e.code,
    e.message,
  ].filter(Boolean).map(String);
  if (e.cause && typeof e.cause === "object") {
    const c = e.cause as { name?: string; code?: string; message?: string };
    parts.push(`cause=${[c.name, c.code, c.message].filter(Boolean).join(" ")}`);
  } else if (e.cause) {
    parts.push(`cause=${String(e.cause)}`);
  }
  if (e.originalError && typeof e.originalError === "object") {
    const o = e.originalError as { name?: string; code?: string; message?: string; stack?: string };
    parts.push(`original=${[o.name, o.code, o.message].filter(Boolean).join(" ")}`);
  } else if (e.originalError) {
    parts.push(`original=${String(e.originalError)}`);
  }
  return parts.join(" | ") || String(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function uploadRetries(): number {
  const raw = Number(process.env.AIEO_ARTIFACT_UPLOAD_RETRIES || 5);
  return Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 5;
}

function retryDelayMs(attempt: number): number {
  return Math.min(15000, 800 * 2 ** Math.max(0, attempt - 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function firstBrandRoot(brand: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, brand);
    try {
      const stat = await fsp.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

async function listLocalBrands(): Promise<string[]> {
  const seen = new Set<string>();
  for (const root of brandsRoots()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidSlug(entry.name)) continue;
      if (fs.existsSync(path.join(root, entry.name, "brand_config.json"))) {
        seen.add(entry.name);
      }
    }
  }
  return Array.from(seen).sort();
}

async function walk(dir: string): Promise<string[]> {
  let entries: fs.Dirent[] = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name.startsWith("_")) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(p));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

function contentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json" || ext === ".jsonl") return "application/json; charset=utf-8";
  if (ext === ".csv") return "text/csv; charset=utf-8";
  if (ext === ".txt") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function objectKeyForFile(prefix: string, brandRoot: string, file: string): string {
  const rel = path.relative(path.dirname(brandRoot), file).replace(/\\/g, "/");
  return `${prefix}/${rel}`;
}

function bundleObjectKey(brand: string): string {
  return path.posix.join(artifactPrefixRoot(), brand, "artifacts", "latest.json.gz");
}

function bundleManifestObjectKey(brand: string): string {
  return path.posix.join(artifactPrefixRoot(), brand, "artifacts", "manifest.json");
}

function supabaseStorageObjectUrl(bucket: string, key: string): string {
  const rawUrl = process.env.SUPABASE_URL;
  if (!rawUrl) throw new Error("SUPABASE_URL is not set");
  const baseUrl = rawUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  return `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;
}

async function uploadObjectDirect(params: {
  bucket: string;
  key: string;
  body: Buffer;
  contentType: string;
}) {
  const token = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!token) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  const res = await fetch(supabaseStorageObjectUrl(params.bucket, params.key), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      apikey: token,
      "x-upsert": "true",
      "cache-control": "max-age=3600",
      "content-type": params.contentType,
    },
    body: params.body as unknown as BodyInit,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 500)}` : ""}`);
  }
}

async function uploadOneFile(params: {
  storage: ReturnType<ReturnType<typeof getServiceClient>["storage"]["from"]>;
  bucket: string;
  key: string;
  body: Buffer;
  contentType: string;
}) {
  const { error } = await params.storage.upload(params.key, params.body, {
    upsert: true,
    contentType: params.contentType,
  });
  if (!error) return;

  try {
    await uploadObjectDirect({
      bucket: params.bucket,
      key: params.key,
      body: params.body,
      contentType: params.contentType,
    });
  } catch (directError) {
    throw new Error(`SDK: ${describeError(error)}; direct: ${describeError(directError)}`);
  }
}

async function uploadObjectWithRetries(params: {
  storage: ReturnType<ReturnType<typeof getServiceClient>["storage"]["from"]>;
  bucket: string;
  key: string;
  body: Buffer;
  contentType: string;
}) {
  process.stdout.write(`  • uploading ${params.key} (${formatBytes(params.body.length)}) ... `);
  let lastError: unknown = null;
  const attempts = uploadRetries();
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await uploadOneFile(params);
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      if (attempt < attempts) {
        const delay = retryDelayMs(attempt);
        process.stdout.write(`retry ${attempt}/${attempts} in ${delay}ms ... `);
        await sleep(delay);
      }
    }
  }
  if (lastError) {
    process.stdout.write("failed\n");
    throw new Error(`${params.key}: ${describeError(lastError)}`);
  }
  process.stdout.write("ok\n");
}

async function artifactFiles(brandRoot: string): Promise<string[]> {
  const files: string[] = [];
  for (const name of [
    "brand_config.json",
    "brand_kb_extra.json",
    "prompts.csv",
  ]) {
    const p = path.join(brandRoot, name);
    if (fs.existsSync(p)) files.push(p);
  }

  const results = path.join(brandRoot, "results");
  for (const name of [
    "audit_metadata.json",
    "classifier_spec.json",
    "latest_run.txt",
    "parsed_results.csv",
    "raw_responses.json",
    "citation_pages.json",
  ]) {
    const p = path.join(results, name);
    if (fs.existsSync(p)) files.push(p);
  }

  let resultEntries: fs.Dirent[] = [];
  try {
    resultEntries = await fsp.readdir(results, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of resultEntries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "history" || entry.name.startsWith("dashboard")) {
      files.push(...await walk(path.join(results, entry.name)));
    }
  }
  return Array.from(new Set(files)).sort();
}

async function buildBundle(brand: string, brandRoot: string): Promise<{
  bundle: ArtifactBundle;
  fileKeys: string[];
  artifactBytes: number;
}> {
  const prefix = artifactPrefixRoot();
  const files = await artifactFiles(brandRoot);
  const generatedAt = new Date().toISOString();
  const bundle: ArtifactBundle = {
    version: 1,
    brand,
    generatedAt,
    files: {},
  };
  let artifactBytes = 0;

  for (const file of files) {
    const stat = await fsp.stat(file);
    const key = objectKeyForFile(prefix, brandRoot, file);
    bundle.files[key] = {
      text: await fsp.readFile(file, "utf8"),
      contentType: contentType(file),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    artifactBytes += stat.size;
  }

  return { bundle, fileKeys: Object.keys(bundle.files).sort(), artifactBytes };
}

async function uploadBundleBrand(brand: string, options: { dryRun?: boolean } = {}): Promise<number> {
  const brandRoot = await firstBrandRoot(brand);
  if (!brandRoot) throw new Error(`local brand not found: ${brand}`);
  const bucket = artifactBucketName();
  if (!bucket) throw new Error("SUPABASE_ARTIFACT_BUCKET is not set");
  const sb = getServiceClient();
  const storage = sb.storage.from(bucket);
  const { bundle, fileKeys, artifactBytes } = await buildBundle(brand, brandRoot);
  const bundleKey = bundleObjectKey(brand);
  const bundleBody = Buffer.from(JSON.stringify(bundle));
  const gzipBody = gzipSync(bundleBody, { level: 9 });
  const manifest: ArtifactBundleManifest = {
    version: 1,
    brand,
    generatedAt: bundle.generatedAt,
    bundleKey,
    fileCount: fileKeys.length,
    artifactBytes,
    jsonBytes: bundleBody.length,
    gzipBytes: gzipBody.length,
    files: fileKeys,
  };
  const manifestBody = Buffer.from(JSON.stringify(manifest, null, 2));

  if (options.dryRun) {
    console.log(
      `  • bundle ${bundleKey} (${fileKeys.length}개 파일, raw=${formatBytes(artifactBytes)}, json=${formatBytes(bundleBody.length)}, gzip=${formatBytes(gzipBody.length)})`,
    );
    console.log(`  • manifest ${bundleManifestObjectKey(brand)} (${formatBytes(manifestBody.length)})`);
    return 2;
  }

  await uploadObjectWithRetries({
    storage,
    bucket,
    key: bundleKey,
    body: gzipBody,
    contentType: "application/gzip",
  });
  await uploadObjectWithRetries({
    storage,
    bucket,
    key: bundleManifestObjectKey(brand),
    body: manifestBody,
    contentType: "application/json; charset=utf-8",
  });
  return 2;
}

async function uploadIndividualBrand(brand: string, options: { dryRun?: boolean } = {}): Promise<number> {
  const brandRoot = await firstBrandRoot(brand);
  if (!brandRoot) throw new Error(`local brand not found: ${brand}`);
  const bucket = artifactBucketName();
  if (!bucket) throw new Error("SUPABASE_ARTIFACT_BUCKET is not set");
  const prefix = artifactPrefixRoot();
  const sb = getServiceClient();
  const storage = sb.storage.from(bucket);
  const files = await artifactFiles(brandRoot);
  let uploaded = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const key = objectKeyForFile(prefix, brandRoot, file);
    const stat = await fsp.stat(file);
    const label = `[${i + 1}/${files.length}] ${key} (${formatBytes(stat.size)})`;
    if (options.dryRun) {
      console.log(`  • ${label}`);
      uploaded += 1;
      continue;
    }
    process.stdout.write(`  • uploading ${label} ... `);
    const body = await fsp.readFile(file);
    const type = contentType(file);
    let lastError: unknown = null;
    const attempts = uploadRetries();
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await uploadOneFile({ storage, bucket, key, body, contentType: type });
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (attempt < attempts) {
          const delay = retryDelayMs(attempt);
          process.stdout.write(`retry ${attempt}/${attempts} in ${delay}ms ... `);
          await sleep(delay);
        }
      }
    }
    if (lastError) {
      process.stdout.write("failed\n");
      throw new Error(`${key}: ${describeError(lastError)}`);
    }
    process.stdout.write("ok\n");
    uploaded += 1;
  }
  return uploaded;
}

async function ensureBucket() {
  const bucket = artifactBucketName();
  if (!bucket) throw new Error("SUPABASE_ARTIFACT_BUCKET is not set");
  const sb = getServiceClient();
  let data: { name: string }[] | null = null;
  try {
    const result = await sb.storage.listBuckets();
    if (result.error) throw result.error;
    data = result.data;
  } catch (e) {
    throw new Error(`bucket list failed: ${describeError(e)}`);
  }
  if (data?.some((item) => item.name === bucket)) return;
  try {
    const { error: createError } = await sb.storage.createBucket(bucket, {
      public: false,
      fileSizeLimit: "50MB",
    });
    if (createError) throw createError;
  } catch (e) {
    throw new Error(`bucket create failed: ${describeError(e)}`);
  }
  console.log(`  ✓ bucket created: ${bucket}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const uploadIdx = argv.indexOf("--upload");
  const target = uploadIdx >= 0 ? argv[uploadIdx + 1] : "";
  const dryRun = argv.includes("--dry-run");
  const individual = argv.includes("--individual");
  if (!target) fail("사용법: tsx scripts/artifacts-sync.ts --upload <brand|all> [--individual]");
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
  if (!artifactBucketName()) fail("SUPABASE_ARTIFACT_BUCKET 미설정");
  if (!dryRun) await ensureBucket();

  const brands = target === "all" ? await listLocalBrands() : [target];
  if (target !== "all" && !isValidSlug(target)) fail(`invalid brand slug: ${target}`);
  if (brands.length === 0) fail("업로드할 브랜드 없음");

  const mode = individual ? "individual files" : "compressed bundle";
  console.log(`▶ Supabase Storage ${dryRun ? "업로드 계획" : "업로드"} (${brands.length}개 브랜드, mode=${mode}, bucket=${artifactBucketName()}, prefix=${artifactPrefixRoot()})`);
  for (const brand of brands) {
    const count = individual
      ? await uploadIndividualBrand(brand, { dryRun })
      : await uploadBundleBrand(brand, { dryRun });
    console.log(`  ✓ ${brand}: ${count}개 ${individual ? "파일" : "오브젝트"} ${dryRun ? "확인" : "업로드"}`);
  }
  console.log("완료.");
}

main().catch((e) => fail(describeError(e)));
