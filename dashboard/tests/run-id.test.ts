import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { isSafeRunId, resolveExistingRunDirectory } from "../lib/run-id";

test("run ids are bounded single components and reject dot segments", () => {
  assert.equal(isSafeRunId("20260710-120000-000001-brand"), true);
  assert.equal(isSafeRunId("."), false);
  assert.equal(isSafeRunId(".."), false);
  assert.equal(isSafeRunId(".hidden"), false);
  assert.equal(isSafeRunId("../outside"), false);
  assert.equal(isSafeRunId(`a${"x".repeat(128)}`), false);
});

test("run directory resolution accepts only a real direct child", async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "aao-run-id-"));
  t.after(async () => fs.rm(temporary, { recursive: true, force: true }));
  const runs = path.join(temporary, "runs");
  const outside = path.join(temporary, "outside");
  const valid = path.join(runs, "run-1");
  await fs.mkdir(valid, { recursive: true });
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(runs, "run-link"));

  assert.equal(await resolveExistingRunDirectory(runs, "run-1"), await fs.realpath(valid));
  assert.equal(await resolveExistingRunDirectory(runs, ".."), null);
  assert.equal(await resolveExistingRunDirectory(runs, "run-link"), null);
});
