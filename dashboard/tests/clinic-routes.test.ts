import assert from "node:assert/strict";
import test from "node:test";
import { canUseBrandCapability } from "../lib/access";
import { findAccountByEmail } from "../lib/accounts";
import { SESSION_COOKIE, verifySession, type Session } from "../lib/auth";
import { handlePasswordReset, handleSignup } from "../lib/clinic/handlers";
import { requestPasswordReset } from "../lib/clinic/password-reset";
import { createClinicAccount } from "../lib/clinic/signup";
import { handleRecommend, type RecommendDeps } from "../lib/value-axes/recommend-handler";
import { createFakeSupabase, type FakeOptions } from "./fixtures/fake-supabase";
import { PRIVACY_VERSION, TERMS_VERSION } from "../lib/legal/documents";

process.env.SESSION_SECRET = "test-secret-test-secret-test-secret";
const UNIQUE: FakeOptions["unique"] = {
  accounts: ["email"],
  brands: ["slug"],
  password_reset_tokens: ["token_hash"],
};
const GOOD = {
  email: "owner@clinic.example",
  password: "correct-horse-1",
  clinicName: "예시의원",
  websiteUrl: "https://clinic.example/",
  termsVersion: TERMS_VERSION,
  privacyVersion: PRIVACY_VERSION,
  agreeTerms: true,
  agreePrivacy: true,
};
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

// ---- 1) 유료 LLM 라우트는 고객 계정 차단 ----

function recommendDeps(session: Session | null, calls: string[]): RecommendDeps {
  return {
    authorize: async (brand, capability) => {
      calls.push(`authorize:${capability}`);
      if (!session) return { ok: false, response: new Response("unauthorized", { status: 401 }) as never };
      if (!canUseBrandCapability(session, brand, capability)) {
        return { ok: false, response: new Response("forbidden", { status: 403 }) as never };
      }
      return { ok: true, session };
    },
    available: () => true,
    recommend: async () => {
      calls.push("recommend");
      return [];
    },
    isValidSlug: () => true,
  };
}
const customer: Session = { sub: "a", email: "c@x.example", brand: "c_11111111", admin: false, brands: [] };
const admin: Session = { sub: "b", email: "a@x.example", brand: null, admin: true, brands: [] };

test("value-axes recommend (paid LLM): customer 403, anonymous 401, admin 200", async () => {
  const calls: string[] = [];
  assert.equal((await handleRecommend("c_11111111", recommendDeps(customer, calls))).status, 403);
  assert.equal((await handleRecommend("c_11111111", recommendDeps(null, calls))).status, 401);
  assert.ok(!calls.includes("recommend"), "LLM must not run for customer/anonymous");
  assert.equal((await handleRecommend("c_11111111", recommendDeps(admin, calls))).status, 200);
  assert.ok(calls.includes("recommend"));
});

test("recommend route is wired through the admin-only handler", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync("app/api/brands/[brand]/value-axes/recommend/route.ts", "utf8");
  assert.match(src, /handleRecommend/);
  assert.doesNotMatch(src, /brand:configure/);
  const handler = fs.readFileSync("lib/value-axes/recommend-handler.ts", "utf8");
  assert.match(handler, /authorize\(brand, "audit:run"\)/);
});

// ---- 3) 이메일 조회는 와일드카드로 다른 계정을 가리지 못한다 ----

test("findAccountByEmail treats _ and % literally", async () => {
  const fake = createFakeSupabase(
    {
      accounts: [
        { id: "1", email: "firstxlast@x.example", password_hash: "h", brand_slug: "b1", is_admin: false },
        { id: "2", email: "first_last@x.example", password_hash: "h", brand_slug: "b2", is_admin: false },
      ],
    },
    { unique: UNIQUE },
  );
  const a = await findAccountByEmail("first_last@x.example", fake.client);
  assert.equal(a?.id, "2");
  assert.equal((await findAccountByEmail("FIRSTXLAST@x.example", fake.client))?.id, "1");
  assert.equal(await findAccountByEmail("%@x.example", fake.client), null);
  assert.equal(await findAccountByEmail("first%@x.example", fake.client), null);
  assert.equal(await findAccountByEmail("first_last@x.exampl_", fake.client), null);
});

test("signup duplicate check treats _ literally (shadow account is not a duplicate)", async () => {
  const fake = createFakeSupabase({}, { unique: UNIQUE });
  await createClinicAccount({ ...GOOD, email: "firstxlast@x.example" }, { db: fake.client });
  await createClinicAccount({ ...GOOD, email: "first_last@x.example" }, { db: fake.client });
  assert.equal(fake.tables.accounts.length, 2);
});

// ---- 4) 정리 시 만들지 않은 행은 지우지 않는다 ----

test("cleanup does not delete queue rows when brand insert never succeeded", async () => {
  const fake = createFakeSupabase(
    { ops_requests: [{ id: "keep", brand_slug: "c_aaaaaaaa", kind: "run_audit" }] },
    { unique: UNIQUE, failOn: [{ table: "brands", op: "insert" }] },
  );
  await assert.rejects(createClinicAccount(GOOD, { db: fake.client, slug: () => "c_aaaaaaaa" }));
  assert.equal(fake.tables.ops_requests.length, 1);
});

// ---- 5) 폐기 실패 시 새 토큰을 내지 않는다 ----

test("failed revoke issues no new token and does not throw", async () => {
  const seed = createFakeSupabase({}, { unique: UNIQUE });
  await createClinicAccount(GOOD, { db: seed.client });
  const fake = createFakeSupabase(seed.tables, {
    unique: UNIQUE,
    failOn: [{ table: "password_reset_tokens", op: "update" }],
  });
  await requestPasswordReset(GOOD.email, { db: fake.client });
  assert.equal((fake.tables.password_reset_tokens ?? []).length, 0);
  assert.equal(fake.tables.ops_requests.filter((r) => r.kind === "send_password_reset").length, 0);
});

// ---- 6, 7) 라우트 처리 ----

test("signup route: sets session cookie, stores only an IP hash", async () => {
  const fake = createFakeSupabase({}, { unique: UNIQUE });
  const res = await handleSignup(post(GOOD, { "x-forwarded-for": "203.0.113.7, 10.0.0.1" }), { db: fake.client });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; brand: string };
  assert.match(body.brand, /^c_[0-9a-f]{8}$/);
  const cookie = res.cookies.get(SESSION_COOKIE)?.value;
  const session = await verifySession(cookie);
  assert.equal(session?.brand, body.brand);
  assert.equal(session?.admin, false);
  assert.equal(session?.email, GOOD.email);
  assert.ok(canUseBrandCapability(session!, body.brand, "read"));
  assert.ok(!canUseBrandCapability(session!, "c_00000000", "read"));
  const [attempt] = fake.tables.signup_attempts;
  assert.match(String(attempt.ip_hash), /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(fake.tables.signup_attempts).includes("203.0.113.7"));
});

test("signup requires both consents and the current document versions; the account keeps what was agreed", async () => {
  const fake = createFakeSupabase({}, { unique: UNIQUE });
  const deps = { db: fake.client };
  for (const [label, body] of [
    ["약관 미동의", { ...GOOD, agreeTerms: false }],
    ["처리방침 미동의", { ...GOOD, agreePrivacy: undefined }],
    ["동의를 문자열로", { ...GOOD, agreeTerms: "true" }],
    ["낡은 약관 버전", { ...GOOD, termsVersion: "2020-01-01" }],
    ["버전 없음", { ...GOOD, privacyVersion: undefined }],
  ] as const) {
    const res = await handleSignup(post(body), deps);
    assert.equal(res.status, 400, label);
    assert.match(await res.text(), /동의/, label);
  }
  assert.equal(fake.tables.accounts?.length ?? 0, 0, "동의 없이는 계정을 만들지 않는다");

  const res = await handleSignup(post(GOOD), deps);
  assert.equal(res.status, 200);
  const [acct] = fake.tables.accounts;
  assert.equal(acct.terms_version, TERMS_VERSION);
  assert.equal(acct.privacy_version, PRIVACY_VERSION);
  assert.ok(!Number.isNaN(Date.parse(String(acct.terms_agreed_at))));
  assert.ok(!Number.isNaN(Date.parse(String(acct.privacy_agreed_at))));
});

test("auth routes reject non-object bodies and non-string fields with 400", async () => {
  const fake = createFakeSupabase({}, { unique: UNIQUE });
  const deps = { db: fake.client };
  for (const raw of ["null", "[]", "42", "not json"]) {
    assert.equal((await handleSignup(post(raw), deps)).status, 400, `signup ${raw}`);
    assert.equal((await handlePasswordReset(post(raw), deps)).status, 400, `reset ${raw}`);
  }
  assert.equal((await handleSignup(post({ ...GOOD, email: { a: 1 } }), deps)).status, 400);
  assert.equal((await handleSignup(post({ ...GOOD, clinicName: ["x"] }), deps)).status, 400);
  assert.equal((await handlePasswordReset(post({ email: { a: 1 } }), deps)).status, 400);
  assert.equal((await handlePasswordReset(post({ token: { a: 1 }, password: "long-enough-pw" }), deps)).status, 400);
  assert.equal((await handlePasswordReset(post({ token: "t", password: 12345678 }), deps)).status, 400);
  assert.equal((fake.tables.accounts ?? []).length, 0);
});

test("password-reset route: identical status and body for known and unknown email", async () => {
  const fake = createFakeSupabase({}, { unique: UNIQUE });
  await createClinicAccount(GOOD, { db: fake.client });
  const deps = { db: fake.client };
  const known = await handlePasswordReset(post({ email: GOOD.email }), deps);
  const unknown = await handlePasswordReset(post({ email: "nobody@clinic.example" }), deps);
  assert.equal(known.status, unknown.status);
  assert.equal(await known.text(), await unknown.text());
  assert.equal(fake.tables.ops_requests.filter((r) => r.kind === "send_password_reset").length, 1);
  // 장애가 있어도 응답은 같다
  const broken = createFakeSupabase(fake.tables, { unique: UNIQUE, failOn: [{ table: "accounts", op: "select" }] });
  const failed = await handlePasswordReset(post({ email: GOOD.email }), { db: broken.client });
  assert.equal(failed.status, 200);
});

test("password-reset route: bad token gives generic 400", async () => {
  const fake = createFakeSupabase({}, { unique: UNIQUE });
  const res = await handlePasswordReset(post({ token: "nope", password: "long-enough-pw" }), { db: fake.client });
  assert.equal(res.status, 400);
});
