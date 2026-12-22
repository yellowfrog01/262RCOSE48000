import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseAuditProgress,
  readAuditJob,
  terminalAuditStatus,
  withAuditJobLock,
  writeAuditJob,
  type AuditJob,
} from "../lib/runs/audit-jobs";

test("audit job persistence is atomic and tenant-bound", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aao-audit-job-"));
  const jobPath = path.join(dir, ".audit_job.json");
  const job: AuditJob = {
    pid: 12345,
    brand: "alpha",
    max_calls: 10,
    started_at: new Date().toISOString(),
    log_path: path.join(dir, ".audit_log.txt"),
    status: "running",
  };
  try {
    await writeAuditJob(jobPath, job);
    assert.deepEqual(await readAuditJob(jobPath, "alpha"), job);
    assert.equal(await readAuditJob(jobPath, "beta"), null);
    assert.equal(JSON.parse(await readFile(jobPath, "utf8")).brand, "alpha");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit job transitions share one cross-route lock", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aao-audit-job-lock-"));
  const jobPath = path.join(dir, ".audit_job.json");
  let active = 0;
  let maxActive = 0;
  try {
    await Promise.all(
      [30, 5].map((waitMs) =>
        withAuditJobLock(jobPath, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          active -= 1;
        }),
      ),
    );
    assert.equal(maxActive, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid job PIDs fail closed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aao-audit-job-invalid-"));
  const jobPath = path.join(dir, ".audit_job.json");
  try {
    await writeFile(
      jobPath,
      JSON.stringify({
        pid: 1,
        brand: "alpha",
        max_calls: 10,
        started_at: "2026-01-01T00:00:00Z",
        log_path: "x",
        status: "running",
      }),
    );
    assert.equal(await readAuditJob(jobPath, "alpha"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("progress parser returns the latest bounded tail", () => {
  const lines = Array.from({ length: 20 }, (_, index) =>
    `[${index + 1}/20] prompt-${index + 1} OK`,
  );
  const progress = parseAuditProgress(lines.join("\n"));
  assert.equal(progress.done, 20);
  assert.equal(progress.total, 20);
  assert.equal(progress.tail.length, 15);
  assert.match(progress.tail[0], /^\[6\/20\]/);
});

test("terminal audit markers take precedence over a stopped fallback", () => {
  assert.equal(terminalAuditStatus("work\nAUDIT_RUN_STATUS=success run_id=run-1\n"), "completed");
  assert.equal(terminalAuditStatus("AUDIT_RUN_STATUS=failed run_id=run-1\n"), "failed");
  assert.equal(terminalAuditStatus("work ended without a marker\n"), "stopped");
});
