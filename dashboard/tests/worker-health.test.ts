import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isPublicPath } from "../lib/access";
import { NEXT_ACTION_LABELS } from "../lib/ops/contracts";
import { handleWorkerHealth, type WorkerHealthDeps } from "../lib/ops/worker-health";
import { createFakeSupabase } from "./fixtures/fake-supabase";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const SECRET = "cron-secret-value";
const HOOK = "https://hooks.example/alert";
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();
const get = (auth?: string) =>
  new Request("http://localhost/api/cron/worker-health", {
    headers: auth ? { authorization: auth } : {},
  });

function setup(seed: Record<string, Record<string, unknown>[]>, over: Partial<WorkerHealthDeps> = {}) {
  const fake = createFakeSupabase(seed);
  const posts: { url: string; body: string }[] = [];
  const errors: string[] = [];
  const deps: WorkerHealthDeps = {
    db: fake.client,
    now: () => NOW,
    env: { CRON_SECRET: SECRET, OPERATOR_ALERT_WEBHOOK_URL: HOOK },
    fetch: async (url, init) => {
      posts.push({ url: String(url), body: String(init?.body) });
      return new Response("ok", { status: 200 });
    },
    logError: (message) => errors.push(message),
    ...over,
  };
  return { fake, posts, errors, deps };
}
const authed = () => get(`Bearer ${SECRET}`);

test("401 without or with a wrong secret, and when CRON_SECRET is unset", async () => {
  const { deps, posts, fake } = setup({ worker_heartbeat: [] });
  assert.equal((await handleWorkerHealth(get(), deps)).status, 401);
  assert.equal((await handleWorkerHealth(get("Bearer nope"), deps)).status, 401);
  assert.equal((await handleWorkerHealth(get(SECRET), deps)).status, 401);
  const unset = { ...deps, env: { OPERATOR_ALERT_WEBHOOK_URL: HOOK } };
  assert.equal((await handleWorkerHealth(get("Bearer undefined"), unset)).status, 401);
  assert.equal((await handleWorkerHealth(get("Bearer "), unset)).status, 401);
  assert.equal(posts.length, 0);
  assert.deepEqual(fake.calls, []);
});

test("fresh heartbeat: no alert", async () => {
  const { deps, posts } = setup({
    worker_heartbeat: [
      { worker_id: "old", last_seen_at: hoursAgo(50) },
      { worker_id: "mac", last_seen_at: hoursAgo(1.9) },
    ],
  });
  const res = await handleWorkerHealth(authed(), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stale: false, alerted: false });
  assert.equal(posts.length, 0);
});

test("stale heartbeat: posts webhook and records it", async () => {
  const { deps, posts, fake } = setup({ worker_heartbeat: [{ worker_id: "mac", last_seen_at: hoursAgo(2.1) }] });
  const res = await handleWorkerHealth(authed(), deps);
  assert.deepEqual(await res.json(), { ok: true, stale: true, alerted: true });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, HOOK);
  assert.match(JSON.parse(posts[0].body).text, /일꾼/);
  assert.equal(fake.tables.ops_events.filter((e) => e.kind === "worker_health.alert").length, 1);
});

test("no heartbeat at all counts as stale", async () => {
  const { deps, posts } = setup({ worker_heartbeat: [] });
  const res = await handleWorkerHealth(authed(), deps);
  assert.deepEqual(await res.json(), { ok: true, stale: true, alerted: true });
  assert.equal(posts.length, 1);
});

test("repeat alerts are throttled to one per 6 hours", async () => {
  const seed = (sentAgo: number) => ({
    worker_heartbeat: [{ worker_id: "mac", last_seen_at: hoursAgo(20) }],
    ops_events: [{ kind: "worker_health.alert", created_at: hoursAgo(sentAgo) }],
  });
  const recent = setup(seed(5.9));
  assert.deepEqual(await (await handleWorkerHealth(authed(), recent.deps)).json(), {
    ok: true, stale: true, alerted: false,
  });
  assert.equal(recent.posts.length, 0);
  const old = setup(seed(6.1));
  assert.equal((await (await handleWorkerHealth(authed(), old.deps)).json()).alerted, true);
});

test("webhook unset or failing: logs an error and does not mark as alerted", async () => {
  const unset = setup({ worker_heartbeat: [] }, { env: { CRON_SECRET: SECRET } });
  assert.deepEqual(await (await handleWorkerHealth(authed(), unset.deps)).json(), {
    ok: true, stale: true, alerted: false,
  });
  assert.equal(unset.errors.length, 1);
  assert.equal((unset.fake.tables.ops_events ?? []).length, 0);

  const failing = setup({ worker_heartbeat: [] }, { fetch: async () => new Response("no", { status: 500 }) });
  assert.equal((await (await handleWorkerHealth(authed(), failing.deps)).json()).alerted, false);
  assert.equal(failing.errors.length, 1);
  assert.equal((failing.fake.tables.ops_events ?? []).length, 0);

  const throwing = setup({ worker_heartbeat: [] }, {
    fetch: async () => { throw new Error("network"); },
  });
  assert.equal((await handleWorkerHealth(authed(), throwing.deps)).status, 200);
  assert.equal(throwing.errors.length, 1);
});

test("unreadable heartbeat returns 503 and does not claim the worker is down", async () => {
  const fake = createFakeSupabase({}, { failOn: [{ table: "worker_heartbeat", op: "select" }] });
  const { deps, posts } = setup({}, { db: fake.client });
  assert.equal((await handleWorkerHealth(authed(), deps)).status, 503);
  assert.equal(posts.length, 0);
});

test("only the exact cron path is public", () => {
  assert.equal(isPublicPath("/api/cron/worker-health"), true);
  assert.equal(isPublicPath("/api/cron/worker-health/"), false);
  assert.equal(isPublicPath("/api/cron/worker-health/x"), false);
  assert.equal(isPublicPath("/api/cron/other"), false);
  assert.equal(isPublicPath("/api/cron"), false);
});

test("vercel cron runs every 10 minutes and the route is wired to the handler", () => {
  const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
  assert.deepEqual(vercel.crons, [{ path: "/api/cron/worker-health", schedule: "*/10 * * * *" }]);
  assert.match(readFileSync("app/api/cron/worker-health/route.ts", "utf8"), /handleWorkerHealth/);
});

test("worker next_action codes have board labels", () => {
  assert.ok(NEXT_ACTION_LABELS.budget_blocked);
  assert.ok(NEXT_ACTION_LABELS.retry_wait);
});

// ---- 일꾼과 무관하게 cron 이 지키는 보관 기한 ----

test("cron wipes expired inquiry text even when the worker is dead, and leaves fresh rows alone", async () => {
  const old = hoursAgo(25);
  const fresh = hoursAgo(23);
  const { fake, deps } = setup({
    worker_heartbeat: [],
    inquiry_uploads: [
      { id: "p", brand_slug: "c_1", status: "pending", masked_rows: ["가"], created_at: old },
      { id: "q", brand_slug: "c_2", status: "processing", masked_rows: ["나"], created_at: old },
      { id: "d", brand_slug: "c_1", status: "done", masked_rows: ["다"], created_at: old },
      { id: "n", brand_slug: "c_1", status: "pending", masked_rows: ["라"], created_at: fresh },
    ],
  });
  assert.equal((await handleWorkerHealth(authed(), deps)).status, 200);
  const byId = Object.fromEntries(fake.tables.inquiry_uploads.map((row) => [row.id, row]));
  assert.equal(byId.p.masked_rows, null);
  assert.equal(byId.p.status, "failed");
  assert.equal(byId.p.error, "expired");
  assert.equal(byId.q.masked_rows, null);
  assert.equal(byId.q.status, "failed");
  assert.equal(byId.d.masked_rows, null);
  assert.equal(byId.d.status, "done", "끝난 건의 상태는 그대로다");
  assert.deepEqual(byId.n.masked_rows, ["라"]);
  assert.equal(byId.n.status, "pending");
});

test("a failed sweep does not stop the health check", async () => {
  const fake = createFakeSupabase(
    { worker_heartbeat: [{ worker_id: "w", last_seen_at: hoursAgo(1) }] },
    { failOn: [{ table: "inquiry_uploads", op: "update" }] },
  );
  const errors: string[] = [];
  const res = await handleWorkerHealth(authed(), {
    db: fake.client, now: () => NOW, env: { CRON_SECRET: SECRET }, logError: (message) => errors.push(message),
  });
  assert.equal(res.status, 200);
  assert.ok(errors.some((message) => message.includes("문의")));
});

test("cron drops throttle rows older than a day", async () => {
  const { fake, deps } = setup({
    worker_heartbeat: [{ worker_id: "w", last_seen_at: hoursAgo(1) }],
    auth_attempts: [{ id: "old", created_at: hoursAgo(25) }, { id: "new", created_at: hoursAgo(1) }],
    signup_attempts: [{ id: "old", created_at: hoursAgo(25) }, { id: "new", created_at: hoursAgo(1) }],
  });
  await handleWorkerHealth(authed(), deps);
  assert.deepEqual(fake.tables.auth_attempts.map((row) => row.id), ["new"]);
  assert.deepEqual(fake.tables.signup_attempts.map((row) => row.id), ["new"]);
});
