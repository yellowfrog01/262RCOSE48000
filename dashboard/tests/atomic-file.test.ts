import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { atomicWriteFile, atomicWriteJson, withFileLock } from "../lib/atomic-file";

test("atomic writers replace content and leave no staging files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aao-atomic-"));
  const file = path.join(dir, "state.json");
  try {
    await atomicWriteFile(file, "old\n");
    await atomicWriteJson(file, { status: "ready" });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { status: "ready" });
    assert.deepEqual(await readdir(dir), ["state.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file locks serialize concurrent read-modify-write sections", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aao-lock-"));
  const file = path.join(dir, "state.json");
  let active = 0;
  let maxActive = 0;
  try {
    await Promise.all(
      [40, 5, 10].map((waitMs) =>
        withFileLock(file, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          active -= 1;
        }),
      ),
    );
    assert.equal(maxActive, 1);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pre-existing locks fail closed instead of being stolen", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aao-lock-held-"));
  const file = path.join(dir, "state.json");
  const lock = path.join(dir, ".state.json.lock");
  try {
    await writeFile(lock, "another-owner\n", "utf8");
    await assert.rejects(
      withFileLock(file, async () => undefined, { timeoutMs: 30 }),
      /file lock timeout/,
    );
    assert.equal(await readFile(lock, "utf8"), "another-owner\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
