import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import bcrypt from "bcryptjs";
import type { PGlite } from "@electric-sql/pglite";
import { SESSION_COOKIE } from "../lib/auth";
import { DUMMY_PASSWORD_HASH, handleLogin, handlePasswordReset } from "../lib/clinic/handlers";
import { LOGIN_FAILURE_LIMIT, RESET_ACCOUNT_LIMIT, RESET_IP_LIMIT } from "../lib/clinic/throttle";
import { createFakeSupabase } from "./fixtures/fake-supabase";
import { createMigratedDb } from "./fixtures/pglite-db";

process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";

const PASSWORD = "correct-horse-1";
const HASH = bcrypt.hashSync(PASSWORD, 4);
const request = (body: unknown, ip = "203.0.113.1") =>
  new Request("http://localhost/api/auth", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
function setup(extra: Record<string, unknown>[] = []) {
  return createFakeSupabase(
    {
      accounts: [{ id: "a1", email: "owner@clinic.example", password_hash: HASH, brand_slug: "c_1", is_admin: false }, ...extra],
      account_brand_access: [],
    },
    { unique: { accounts: ["email"] } },
  );
}
const login = (fake: ReturnType<typeof setup>, email: string, password: string, ip?: string) =>
  handleLogin(request({ email, password }, ip), { db: fake.client });

test("login limit is 10 failures per 15 minutes; reset is 3 per account and 10 per IP an hour", () => {
  assert.equal(LOGIN_FAILURE_LIMIT, 10);
  assert.equal(RESET_ACCOUNT_LIMIT, 3);
  assert.equal(RESET_IP_LIMIT, 10);
});

test("an unknown account costs a real bcrypt comparison at the same rounds as signup", () => {
  assert.equal(DUMMY_PASSWORD_HASH.length, 60);
  assert.equal(bcrypt.getRounds(DUMMY_PASSWORD_HASH), 10);
});

test("a right password logs in and sets the session", async () => {
  const fake = setup();
  const res = await login(fake, "Owner@clinic.example ", PASSWORD);
  assert.equal(res.status, 200);
  assert.ok(res.cookies.get(SESSION_COOKIE)?.value);
});

test("known and unknown accounts get the same failure, and the same lockout", async () => {
  const fake = setup();
  const known = await login(fake, "owner@clinic.example", "wrong-password");
  const unknown = await login(fake, "nobody@clinic.example", "wrong-password", "203.0.113.2");
  assert.equal(known.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(await known.text(), await unknown.text());

  const lock = async (email: string, ip: string) => {
    let last = await login(fake, email, "wrong-password", ip);
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) last = await login(fake, email, "wrong-password", ip);
    return last;
  };
  const lockedKnown = await lock("owner@clinic.example", "203.0.113.3");
  const lockedUnknown = await lock("nobody@clinic.example", "203.0.113.4");
  assert.equal(lockedKnown.status, 429);
  assert.equal(lockedUnknown.status, 429);
  const text = await lockedKnown.text();
  assert.equal(text, await lockedUnknown.text());
  assert.match(text, /[가-힣]/);
});

test("account lock: failures from many IPs lock that account, even for the right password; others are free", async () => {
  const fake = setup([{ id: "a2", email: "other@clinic.example", password_hash: HASH, brand_slug: "c_2", is_admin: false }]);
  for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
    assert.equal((await login(fake, "owner@clinic.example", "wrong-password", `198.51.100.${i}`)).status, 401);
  }
  assert.equal((await login(fake, "owner@clinic.example", PASSWORD, "198.51.100.200")).status, 429);
  assert.equal((await login(fake, "other@clinic.example", PASSWORD, "198.51.100.200")).status, 200);
});

test("IP lock: failures across accounts lock the IP; another IP is free", async () => {
  const fake = setup();
  for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
    assert.equal((await login(fake, `user${i}@clinic.example`, "wrong-password", "192.0.2.7")).status, 401);
  }
  assert.equal((await login(fake, "owner@clinic.example", PASSWORD, "192.0.2.7")).status, 429);
  assert.equal((await login(fake, "owner@clinic.example", PASSWORD, "192.0.2.8")).status, 200);
});

test("success clears the account's failures and does not use up the IP", async () => {
  const fake = setup();
  for (let i = 0; i < LOGIN_FAILURE_LIMIT - 1; i++) await login(fake, "owner@clinic.example", "wrong-password", `198.51.100.${i}`);
  assert.equal((await login(fake, "owner@clinic.example", PASSWORD)).status, 200);
  assert.equal((await login(fake, "owner@clinic.example", "wrong-password", "198.51.100.99")).status, 401, "다시 처음부터 센다");
  for (let i = 0; i < LOGIN_FAILURE_LIMIT + 5; i++) {
    assert.equal((await login(fake, "owner@clinic.example", PASSWORD, "192.0.2.9")).status, 200, "병원 공용 IP 의 정상 로그인은 쌓이지 않는다");
  }
});

test("the store holds hashes only", async () => {
  const fake = setup();
  await login(fake, "owner@clinic.example", "wrong-password", "203.0.113.77");
  await handlePasswordReset(request({ email: "owner@clinic.example" }, "203.0.113.77"), { db: fake.client });
  const stored = JSON.stringify(fake.tables.auth_attempts);
  assert.ok(fake.tables.auth_attempts.length >= 4);
  assert.ok(!stored.includes("203.0.113.77"));
  assert.ok(!stored.includes("owner@"));
  for (const row of fake.tables.auth_attempts) assert.match(String(row.key_hash), /^[0-9a-f]{64}$/);
});

test("if the throttle cannot be read, login fails closed in Korean", async () => {
  const fake = createFakeSupabase(
    { accounts: [{ id: "a1", email: "owner@clinic.example", password_hash: HASH, brand_slug: "c_1", is_admin: false }] },
    { failRpc: ["take_auth_attempt"] },
  );
  const res = await login(fake, "owner@clinic.example", PASSWORD);
  assert.equal(res.status, 503);
  assert.match(await res.text(), /[가-힣]/);
  assert.equal(res.cookies.get(SESSION_COOKIE), undefined);
});

test("login still rejects a malformed request before touching the store", async () => {
  const fake = setup();
  const empty = await handleLogin(request({ email: "", password: "" }), { db: fake.client });
  assert.equal(empty.status, 400);
  assert.deepEqual(fake.calls, []);
});

const queued = (fake: ReturnType<typeof setup>) => (fake.tables.ops_requests ?? []).filter((row) => row.kind === "send_password_reset").length;

test("reset: the fourth request for an account in an hour looks the same and sends nothing", async () => {
  const fake = setup();
  const reset = (ip: string) => handlePasswordReset(request({ email: "owner@clinic.example" }, ip), { db: fake.client });
  const first = await reset("203.0.113.10");
  assert.equal(first.status, 200);
  const body = await first.text();
  await reset("203.0.113.11");
  await reset("203.0.113.12");
  const calls = fake.calls.length;
  const fourth = await reset("203.0.113.13");
  assert.equal(fourth.status, 200);
  assert.equal(await fourth.text(), body);
  assert.deepEqual(fake.calls.slice(calls), ["rpc:take_auth_attempt"], "넘으면 계정을 찾지도 않는다");
  assert.equal(queued(fake), 1, "60초 재요청 제한으로 메일은 1통");
});

test("reset: the eleventh request from one IP is dropped; another IP still works", async () => {
  const fake = setup();
  for (let i = 0; i < RESET_IP_LIMIT; i++) {
    assert.equal((await handlePasswordReset(request({ email: `u${i}@clinic.example` }, "192.0.2.50"), { db: fake.client })).status, 200);
  }
  const blocked = await handlePasswordReset(request({ email: "owner@clinic.example" }, "192.0.2.50"), { db: fake.client });
  assert.equal(blocked.status, 200);
  assert.equal(queued(fake), 0);
  await handlePasswordReset(request({ email: "owner@clinic.example" }, "192.0.2.51"), { db: fake.client });
  assert.equal(queued(fake), 1);
});

test("reset: a store failure is silent and sends nothing", async () => {
  const fake = createFakeSupabase(
    { accounts: [{ id: "a1", email: "owner@clinic.example", password_hash: HASH, brand_slug: "c_1", is_admin: false }] },
    { failRpc: ["take_auth_attempt"] },
  );
  const res = await handlePasswordReset(request({ email: "owner@clinic.example" }), { db: fake.client });
  assert.equal(res.status, 200);
  assert.equal(queued(fake), 0);
});

let db: PGlite;
before(async () => {
  db = await createMigratedDb();
});
after(async () => {
  await db.close();
});

const take = (kind: string, ip: string, account: string, ipLimit = 10, accountLimit = 10, seconds = 900) =>
  db
    .query<{ id: string | null }>(
      `select public.take_auth_attempt($1, $2, $3, $4::integer, $5::integer, $6::integer) as id`,
      [kind, ip, account, ipLimit, accountLimit, seconds],
    )
    .then((result) => result.rows[0].id);

test("real SQL: concurrent attempts never pass the limit", async () => {
  const results = await Promise.all(Array.from({ length: 30 }, () => take("login", "ip-a", "acct-a")));
  assert.equal(results.filter(Boolean).length, 10);
  assert.equal(await take("login", "ip-b", "acct-a"), null, "계정이 찼다");
  assert.equal(await take("login", "ip-a", "acct-b"), null, "IP 가 찼다");
  assert.ok(await take("login", "ip-c", "acct-c"));
  assert.ok(await take("reset", "ip-a", "acct-a"), "종류가 다르면 따로 센다");
});

test("real SQL: attempts outside the window do not count", async () => {
  for (let i = 0; i < 10; i++) await take("login", "ip-old", "acct-old");
  assert.equal(await take("login", "ip-old", "acct-old"), null);
  await db.query(`update public.auth_attempts set created_at = now() - interval '16 minutes' where key_hash in ('ip-old', 'acct-old')`);
  assert.ok(await take("login", "ip-old", "acct-old"));
});
