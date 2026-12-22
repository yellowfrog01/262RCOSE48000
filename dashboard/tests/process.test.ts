import assert from "node:assert/strict";
import test from "node:test";
import { runProcess } from "../lib/process";

test("runProcess captures a bounded successful command", async () => {
  const result = await runProcess(process.execPath, ["-e", "process.stdout.write('ok')"], {
    cwd: process.cwd(),
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "ok");
  assert.equal(result.timedOut, false);
});

test("runProcess settles when a command cannot be spawned", async () => {
  const result = await runProcess("definitely-not-a-real-command-aao", [], {
    cwd: process.cwd(),
  });
  assert.equal(result.code, null);
  assert.match(result.stderr, /ENOENT|not-a-real-command/);
});

test("runProcess terminates commands that exceed the deadline", async () => {
  const result = await runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: process.cwd(),
    timeoutMs: 50,
  });
  assert.equal(result.timedOut, true);
});
