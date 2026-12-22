import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { loadClinicBoard } from "../lib/clinic/admin";
import { ADMIN_SIGNUP_ALERT_THRESHOLD } from "../lib/clinic/admin-contracts";
import { handleSignup } from "../lib/clinic/handlers";
import {
  ClinicSignupError,
  createClinicAccount,
  kstDay,
  signupDailyCap,
  signupEnabled,
} from "../lib/clinic/signup";
import { handleWorkerHealth } from "../lib/ops/worker-health";
import { createFakeSupabase } from "./fixtures/fake-supabase";
import { createMigratedDb } from "./fixtures/pglite-db";
import { PRIVACY_VERSION, TERMS_VERSION } from "../lib/legal/documents";

process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";

const NOW = new Date("2026-11-05T03:00:00.000Z");
const person = (n: number) => ({
  email: `owner${n}@clinic.example`,
  password: "correct-horse-1",
  clinicName: `예시의원${n}`,
  websiteUrl: "https://clinic.example/",
  termsVersion: TERMS_VERSION,
  privacyVersion: PRIVACY_VERSION,
  agreeTerms: true,
  agreePrivacy: true,
});
const post = (body: unknown) =>
  new Request("http://localhost/api/auth/signup", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
    body: JSON.stringify(body),
  });
function setup(env: Record<string, string> = {}, now = NOW) {
  const fake = createFakeSupabase({}, { unique: { accounts: ["email"], brands: ["slug"] } });
  const posts: string[] = [];
  const deps = {
    db: fake.client,
    now: () => now,
    env: { OPERATOR_ALERT_WEBHOOK_URL: "https://hooks.example/a", ...env },
    alertFetch: async (_url: string, init?: RequestInit) => {
      posts.push(String(init?.body));
      return new Response("ok", { status: 200 });
    },
  };
  return { fake, deps, posts };
}
async function failure(promise: Promise<unknown>): Promise<ClinicSignupError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ClinicSignupError, String(error));
    return error;
  }
  throw new Error("실패해야 한다");
}

test("kill switch: on by default; off values refuse with a Korean message and write nothing", async () => {
  assert.equal(signupEnabled({}), true);
  assert.equal(signupEnabled({ SIGNUP_ENABLED: "1" }), true);
  assert.equal(signupEnabled({ SIGNUP_ENABLED: "" }), true);
  for (const value of ["0", "false", "off", "no", "OFF"]) {
    assert.equal(signupEnabled({ SIGNUP_ENABLED: value }), false, value);
  }
  const { fake, deps } = setup({ SIGNUP_ENABLED: "0" });
  const res = await handleSignup(post(person(1)), deps);
  assert.equal(res.status, 503);
  assert.match(await res.text(), /가입/);
  assert.deepEqual(fake.calls, [], "차단은 DB 를 건드리기 전에 끝난다");
});

test("daily cap: env value, bad values fall back to 20", () => {
  assert.equal(signupDailyCap({}), 20);
  assert.equal(signupDailyCap({ SIGNUP_DAILY_CAP: "3" }), 3);
  assert.equal(signupDailyCap({ SIGNUP_DAILY_CAP: "0" }), 0);
  for (const bad of ["abc", "-1", "1.5", ""]) assert.equal(signupDailyCap({ SIGNUP_DAILY_CAP: bad }), 20, bad);
});

test("daily cap refuses the next signup with a Korean 429 and creates nothing", async () => {
  const { fake, deps } = setup({ SIGNUP_DAILY_CAP: "2" });
  await createClinicAccount(person(1), deps);
  await createClinicAccount(person(2), deps);
  const refused = await failure(createClinicAccount(person(3), deps));
  assert.equal(refused.status, 429);
  assert.match(refused.message, /오늘/);
  assert.equal(fake.tables.accounts.length, 2);
  assert.equal(fake.tables.brands.length, 2);
  assert.equal(fake.tables.ops_requests.length, 2);
});

test("the cap counts the KST day: 14:59Z and 15:00Z are different days", async () => {
  assert.equal(kstDay(new Date("2026-11-05T14:59:59.000Z")), "2026-11-05");
  assert.equal(kstDay(new Date("2026-11-05T15:00:00.000Z")), "2026-11-06");
  const fake = createFakeSupabase({}, { unique: { accounts: ["email"], brands: ["slug"] } });
  const env = { SIGNUP_DAILY_CAP: "1" };
  await createClinicAccount(person(1), { db: fake.client, env, now: () => new Date("2026-11-05T14:59:59.000Z") });
  await failure(createClinicAccount(person(2), { db: fake.client, env, now: () => new Date("2026-11-05T14:59:59.500Z") }));
  await createClinicAccount(person(3), { db: fake.client, env, now: () => new Date("2026-11-05T15:00:00.000Z") });
  assert.equal(fake.tables.accounts.length, 2);
});

test("a duplicate email probe does not use up a slot", async () => {
  const { fake, deps } = setup({ SIGNUP_DAILY_CAP: "2" });
  await createClinicAccount(person(1), deps);
  assert.equal((await failure(createClinicAccount(person(1), deps))).status, 409);
  await createClinicAccount(person(2), deps);
  assert.equal(fake.tables.accounts.length, 2);
});

test("if the counter cannot be read, signup fails closed", async () => {
  const fake = createFakeSupabase({}, { unique: { accounts: ["email"], brands: ["slug"] }, failRpc: ["claim_signup_slot"] });
  const refused = await failure(createClinicAccount(person(1), { db: fake.client, now: () => NOW }));
  assert.equal(refused.status, 500);
  assert.equal((fake.tables.accounts ?? []).length, 0);
});

test("crossing the alert threshold posts the webhook exactly once that KST day", async () => {
  assert.equal(ADMIN_SIGNUP_ALERT_THRESHOLD, 10);
  const { fake, deps, posts } = setup();
  for (let n = 0; n < ADMIN_SIGNUP_ALERT_THRESHOLD - 1; n++) await createClinicAccount(person(n), deps);
  assert.equal(posts.length, 0);
  await createClinicAccount(person(100), deps);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /가입/);
  await createClinicAccount(person(101), deps);
  assert.equal(posts.length, 1, "하루 한 번");
  assert.ok(fake.tables.ops_events.some((row) => row.kind === "signup.daily_threshold"));
  assert.equal(fake.tables.signup_daily_counters[0].day, "2026-11-05");
  assert.ok(fake.tables.signup_daily_counters[0].alert_sent_at);
});

test("a cap below the threshold alerts when the cap is reached", async () => {
  const { deps, posts } = setup({ SIGNUP_DAILY_CAP: "2" });
  await createClinicAccount(person(1), deps);
  assert.equal(posts.length, 0);
  await createClinicAccount(person(2), deps);
  assert.equal(posts.length, 1);
});

test("a failed webhook does not fail the signup and the 10-minute cron retries it", async () => {
  const { fake, deps } = setup({ SIGNUP_DAILY_CAP: "1" });
  const failing = {
    ...deps,
    alertFetch: async () => new Response("no", { status: 500 }),
  };
  await createClinicAccount(person(1), failing);
  assert.equal(fake.tables.accounts.length, 1);
  assert.equal(fake.tables.signup_daily_counters[0].alert_sent_at, null, "못 보낸 알림은 표시를 남기지 않는다");

  const posts: string[] = [];
  const cron = () =>
    handleWorkerHealth(
      new Request("http://localhost/api/cron/worker-health", { headers: { authorization: "Bearer s" } }),
      {
        db: fake.client,
        now: () => NOW,
        env: { CRON_SECRET: "s", OPERATOR_ALERT_WEBHOOK_URL: "https://hooks.example/a", SIGNUP_DAILY_CAP: "1" },
        fetch: async (_url, init) => {
          posts.push(String(init?.body));
          return new Response("ok", { status: 200 });
        },
        logError: () => undefined,
      },
    );
  fake.tables.worker_heartbeat = [{ worker_id: "w", last_seen_at: NOW.toISOString() }];
  assert.equal((await cron()).status, 200);
  assert.equal(posts.length, 1);
  assert.equal((await cron()).status, 200);
  assert.equal(posts.length, 1, "이미 보냈으면 다시 보내지 않는다");
});

test("the board flags the day at the alert threshold, so it is reachable below the cap", async () => {
  assert.ok(ADMIN_SIGNUP_ALERT_THRESHOLD <= 20);
  for (const [count, flagged] of [[ADMIN_SIGNUP_ALERT_THRESHOLD - 1, false], [ADMIN_SIGNUP_ALERT_THRESHOLD, true]] as const) {
    const accounts = Array.from({ length: count }, (_, i) => ({ id: `a${i}`, brand_slug: `c_${i}`, created_at: NOW.toISOString() }));
    const fake = createFakeSupabase({ accounts });
    const board = await loadClinicBoard({ db: fake.client, now: () => NOW });
    assert.equal(board.signupsFlagged, flagged);
  }
});

let db: PGlite;
before(async () => {
  db = await createMigratedDb();
});
after(async () => {
  await db.close();
});

test("real SQL: concurrent claims never pass the cap, and the counter is per day", async () => {
  const claim = (day: string, cap: number) =>
    db.query<{ n: number }>(`select public.claim_signup_slot($1::date, $2::integer) as n`, [day, cap]).then((r) => r.rows[0].n);
  const results = await Promise.all(Array.from({ length: 50 }, () => claim("2026-11-05", 20)));
  assert.equal(results.filter((n) => n > 0).length, 20);
  assert.equal(results.filter((n) => n === -1).length, 30);
  assert.equal(await claim("2026-11-06", 20), 1);
  const { rows } = await db.query<{ count: number }>(`select count from public.signup_daily_counters where day = '2026-11-05'`);
  assert.equal(rows[0].count, 20);
  assert.equal(await claim("2026-11-05", 0), -1, "상한 0 은 아무도 통과하지 못한다");
  assert.equal(await claim("2026-11-07", 0), -1, "새 날의 상한 0 도 마찬가지다");
});
