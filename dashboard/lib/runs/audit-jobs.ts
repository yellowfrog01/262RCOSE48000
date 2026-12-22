import fs from "node:fs/promises";
import path from "node:path";
import { brandsRoots, isValidSlug } from "../paths";
import { runProcess } from "../process";
import { atomicWriteJson, withFileLock } from "../atomic-file";

export type AuditJobStatus = "running" | "completed" | "stopped" | "failed";
export type AuditProcessState = "alive" | "dead" | "unknown";

export interface AuditJob {
  pid: number;
  brand: string;
  run_id?: string;
  max_calls: number;
  started_at: string;
  log_path: string;
  status: AuditJobStatus;
}

export interface AuditRuntimePaths {
  repoRoot: string;
  brandDir: string;
  brandConfig: string;
  resultsDir: string;
  jobPath: string;
  logPath: string;
}

const JOB_FILENAME = ".audit_job.json";
const LOG_FILENAME = ".audit_log.txt";
const STATUSES = new Set<AuditJobStatus>(["running", "completed", "stopped", "failed"]);

export async function resolveAuditRuntimePaths(slug: string): Promise<AuditRuntimePaths | null> {
  if (!isValidSlug(slug)) return null;
  for (const root of brandsRoots()) {
    const brandDir = path.join(root, slug);
    const brandConfig = path.join(brandDir, "brand_config.json");
    const resultsDir = path.join(brandDir, "results");
    const repoRoot = path.dirname(root);
    try {
      const [configStat, resultsStat, pipelineStat] = await Promise.all([
        fs.stat(brandConfig),
        fs.stat(resultsDir),
        fs.stat(path.join(repoRoot, "pipeline", "03_run_audit.py")),
      ]);
      if (!configStat.isFile() || !resultsStat.isDirectory() || !pipelineStat.isFile()) continue;
      return {
        repoRoot,
        brandDir,
        brandConfig,
        resultsDir,
        jobPath: path.join(resultsDir, JOB_FILENAME),
        logPath: path.join(resultsDir, LOG_FILENAME),
      };
    } catch {
      // try next root
    }
  }
  return null;
}

function parseAuditJob(value: unknown, expectedBrand: string): AuditJob | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const status = String(row.status ?? "") as AuditJobStatus;
  const runId = row.run_id ? String(row.run_id) : "";
  const job: AuditJob = {
    pid: Number(row.pid),
    brand: String(row.brand ?? ""),
    ...(runId ? { run_id: runId } : {}),
    max_calls: Number(row.max_calls),
    started_at: String(row.started_at ?? ""),
    log_path: String(row.log_path ?? ""),
    status,
  };
  if (
    job.brand !== expectedBrand ||
    !Number.isSafeInteger(job.pid) ||
    job.pid <= 1 ||
    !Number.isSafeInteger(job.max_calls) ||
    job.max_calls <= 0 ||
    !job.started_at ||
    !STATUSES.has(job.status)
  ) {
    return null;
  }
  return job;
}

export async function readAuditJob(jobPath: string, expectedBrand: string): Promise<AuditJob | null> {
  try {
    return parseAuditJob(JSON.parse(await fs.readFile(jobPath, "utf8")), expectedBrand);
  } catch {
    return null;
  }
}

export async function writeAuditJob(jobPath: string, job: AuditJob): Promise<void> {
  await atomicWriteJson(jobPath, job);
}

/** Serialize every start/status/stop read-modify-write of one brand job. */
export async function withAuditJobLock<T>(
  jobPath: string,
  task: () => Promise<T>,
): Promise<T> {
  return withFileLock(jobPath, task, { timeoutMs: 30_000 });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Verify PID ownership without treating a transient `ps` failure as process death. */
export async function inspectAuditProcess(job: AuditJob): Promise<AuditProcessState> {
  if (!isPidAlive(job.pid)) return "dead";
  const result = await runProcess("ps", ["-p", String(job.pid), "-o", "command="], {
    cwd: process.cwd(),
    timeoutMs: 2_000,
    maxOutputBytes: 16_384,
  });
  if (result.code !== 0 || result.timedOut || result.outputLimitExceeded) return "unknown";
  const command = result.stdout;
  return (
    command.includes("03_run_audit.py") &&
    (command.includes(`brands/${job.brand}/brand_config.json`) ||
      command.includes(`/${job.brand}/brand_config.json`))
  ) ? "alive" : "dead";
}

export function terminalAuditStatus(log: string): AuditJobStatus {
  if (log.includes("AUDIT_RUN_STATUS=success")) return "completed";
  if (log.includes("AUDIT_RUN_STATUS=failed")) return "failed";
  return "stopped";
}

export function parseAuditProgress(log: string): { done: number; total: number; tail: string[] } {
  const lines = log.split("\n").filter(Boolean);
  let done = 0;
  let total = 0;
  for (const line of lines) {
    const match = line.match(/^\[(\d+)\/(\d+)\]/);
    if (!match) continue;
    done = Math.max(done, Number(match[1]));
    total = Number(match[2]);
  }
  return { done, total, tail: lines.slice(-15) };
}
