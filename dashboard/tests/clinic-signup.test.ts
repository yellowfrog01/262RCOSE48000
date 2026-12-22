import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import bcrypt from "bcryptjs";
import { canAccessBrand, isPublicPath, loginBrand } from "../lib/access";
import { requestPasswordReset, resetPassword } from "../lib/clinic/password-reset";
import {
  clinicSlug,
  ClinicSignupError,
  createClinicAccount,
  SIGNUP_LIMIT_PER_HOUR,
} from "../lib/clinic/signup";
import { createFakeSupabase, type FakeOptions } from "./fixtures/fake-supabase";
import { PRIVACY_VERSION, TERMS_VERSION } from "../lib/legal/documents";

const UNIQUE: FakeOptions["unique"] = {
  accounts: ["email"],
  brands: ["slug"],
  password_reset_tokens: ["token_hash"],
};
const GOOD = {
  email: "Owner@Clinic.example",
  password: "correct-horse-1",
  clinicName: "예시의원",
  websiteUrl: "https://clinic.example/",
  termsVersion: TERMS_VERSION,
  privacyVersion: PRIVACY_VERSION,
  agreeTerms: true,
  agreePrivacy: true,
};

function setup(seed: Record<string, Record<string, unknown>[]> = {}, opts: FakeOptions = {}) {
  const fake = createFakeSupabase(seed, { unique: UNIQUE, ...opts });
  return { fake, deps: { db: fake.client } };
}
async function status(p: Promise<unknown>): Promise<number | string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ClinicSignupError ? e.status : `other:${String(e)}`;
  }
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("slug matches worker rule", () => assert.match(clinicSlug(), /^c_[0-9a-f]{8}$/));

test("rejects password under 8 chars", async () => {
  const { fake, deps } = setup();
  assert.equal(await status(createClinicAccount({ ...GOOD, password: "short7!" }, deps)), 400);
  assert.equal((fake.tables.accounts ?? []).length, 0);
});

test("rejects password over bcrypt's 72-byte limit", async () => {
  const { deps } = setup();
  assert.equal(await status(createClinicAccount({ ...GOOD, password: "가".repeat(25) }, deps)), 400);
});

test("rejects non-http website url", async () => {
  const { deps } = setup();
  for (const websiteUrl of ["javascript:alert(1)", "ftp://x.example", "not a url", ""]) {
    assert.equal(await status(createClinicAccount({ ...GOOD, websiteUrl }, deps)), 400, websiteUrl);
  }
});

test("rejects bad email and empty clinic name", async () => {
  const { deps } = setup();
  assert.equal(await status(createClinicAccount({ ...GOOD, email: "nope" }, deps)), 400);
  assert.equal(await status(createClinicAccount({ ...GOOD, clinicName: "  " }, deps)), 400);
});

test("duplicate email returns 409 without leaking other fields", async () => {
  const { fake, deps } = setup();
  await createClinicAccount(GOOD, deps);
  let caught: unknown;
  try {
    await createClinicAccount({ ...GOOD, email: "owner@clinic.example", clinicName: "다른병원" }, deps);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof ClinicSignupError);
  assert.equal(caught.status, 409);
  const existingSlug = String(fake.tables.accounts[0].brand_slug);
  assert.ok(!caught.message.includes(existingSlug));
  assert.ok(!caught.message.toLowerCase().includes("clinic.example"));
  assert.equal(fake.tables.ops_requests.length, 1, "no extra queue rows");
  assert.equal(fake.tables.brands.length, 1);
  assert.equal(fake.tables.accounts.length, 1);
});

test("a blog-only clinic does not register the shared host as its domain", async () => {
  const { fake, deps } = setup();
  await createClinicAccount({ ...GOOD, websiteUrl: "https://blog.naver.com/clinic" }, deps);
  const brand = fake.tables.brands[0];
  assert.deepEqual(brand.domains, []);
  assert.equal(brand.brand_url, "https://blog.naver.com/clinic");
});

test("creates account, brand, onboarding(created), brand_ops, start_research", async () => {
  const { fake, deps } = setup();
  const { accountId, brandSlug } = await createClinicAccount(GOOD, deps);
  assert.match(brandSlug, /^c_[0-9a-f]{8}$/);

  const acct = fake.tables.accounts[0];
  assert.equal(acct.id, accountId);
  assert.equal(acct.email, "owner@clinic.example");
  assert.equal(acct.is_admin, false);
  assert.equal(acct.brand_slug, brandSlug);
  assert.notEqual(acct.password_hash, GOOD.password);
  assert.ok(await bcrypt.compare(GOOD.password, String(acct.password_hash)));

  const brand = fake.tables.brands[0];
  assert.equal(brand.slug, brandSlug);
  assert.equal(brand.name, "예시의원");
  assert.equal(brand.brand_url, "https://clinic.example/");
  assert.deepEqual(brand.domains, ["clinic.example"]);
  assert.equal(brand.status, "active");

  assert.deepEqual(
    fake.tables.brand_onboarding.map((r) => [r.brand_slug, r.display_name, r.status]),
    [[brandSlug, "예시의원", "created"]],
  );
  assert.deepEqual(fake.tables.brand_ops.map((r) => r.brand_slug), [brandSlug]);

  const [req] = fake.tables.ops_requests;
  assert.equal(req.kind, "start_research");
  assert.equal(req.brand_slug, brandSlug);
  assert.equal(req.status, "pending");
  assert.equal(req.requested_by, accountId);
  assert.deepEqual(req.payload, { display_name: "예시의원", website_url: "https://clinic.example/" });

  // 세션이 기존 access 정책으로 본인 브랜드에 도달한다.
  const scope = { admin: false, brand: acct.brand_slug as string, brands: [] as string[] };
  assert.equal(loginBrand(scope), brandSlug);
  assert.ok(canAccessBrand(scope, brandSlug));
  assert.ok(!canAccessBrand(scope, "c_00000000"));
});

test("slug collision retries with a new slug", async () => {
  const { fake, deps } = setup({ brands: [{ slug: "c_aaaaaaaa", name: "기존" }] });
  const slugs = ["c_aaaaaaaa", "c_aaaaaaaa", "c_bbbbbbbb"];
  const res = await createClinicAccount(GOOD, { ...deps, slug: () => slugs.shift()! });
  assert.equal(res.brandSlug, "c_bbbbbbbb");
  assert.equal(fake.tables.brands.length, 2);
});

test("partial failure cleans up so the same email can retry", async () => {
  for (const table of ["brand_onboarding", "brand_ops", "ops_requests"]) {
    const { fake, deps } = setup({}, { failOn: [{ table, op: "insert" }] });
    assert.equal(await status(createClinicAccount(GOOD, deps)), 500, table);
    for (const t of ["accounts", "brands", "brand_onboarding", "brand_ops", "ops_requests"]) {
      assert.equal((fake.tables[t] ?? []).length, 0, `${table} failure left rows in ${t}`);
    }
    // 같은 이메일로 재시도 (실패 주입 해제를 위해 새 fake 에 같은 상태 없음 확인 후 성공)
    const retry = setup(fake.tables);
    await createClinicAccount(GOOD, retry.deps);
    assert.equal(retry.fake.tables.accounts.length, 1);
  }
});

test("rate limit: 11th signup in an hour from one IP gets 429; stores only a hash", async () => {
  const { fake, deps } = setup();
  const ipHash = sha("203.0.113.9");
  for (let i = 0; i < SIGNUP_LIMIT_PER_HOUR; i++) {
    await createClinicAccount({ ...GOOD, email: `u${i}@clinic.example` }, { ...deps, ipHash });
  }
  assert.equal(await status(createClinicAccount({ ...GOOD, email: "u99@clinic.example" }, { ...deps, ipHash })), 429);
  assert.equal(fake.tables.accounts.length, SIGNUP_LIMIT_PER_HOUR);
  // 다른 IP 는 영향 없음
  await createClinicAccount({ ...GOOD, email: "other@clinic.example" }, { ...deps, ipHash: sha("198.51.100.1") });
  assert.ok(fake.tables.signup_attempts.every((r) => /^[0-9a-f]{64}$/.test(String(r.ip_hash))));
  assert.ok(!JSON.stringify(fake.tables.signup_attempts).includes("203.0.113.9"));
});

test("rate limit ignores attempts older than an hour", async () => {
  const ipHash = sha("203.0.113.9");
  const old = new Date(Date.now() - 2 * 3600_000).toISOString();
  const seed = { signup_attempts: Array.from({ length: 20 }, () => ({ ip_hash: ipHash, created_at: old })) };
  const { deps } = setup(seed);
  await createClinicAccount(GOOD, { ...deps, ipHash });
});

test("validation failures do not consume rate limit", async () => {
  const { fake, deps } = setup();
  await status(createClinicAccount({ ...GOOD, password: "x" }, { ...deps, ipHash: sha("1.1.1.1") }));
  assert.equal((fake.tables.signup_attempts ?? []).length, 0);
});

// ---- 비밀번호 재설정 ----

async function seedAccount() {
  const ctx = setup();
  const { accountId, brandSlug } = await createClinicAccount(GOOD, ctx.deps);
  return { ...ctx, accountId, brandSlug };
}
const resetReqs = (t: Record<string, Record<string, unknown>[]>) =>
  (t.ops_requests ?? []).filter((r) => r.kind === "send_password_reset");

test("reset for unknown email looks identical to known email", async () => {
  const { fake, deps, accountId } = await seedAccount();
  const c0 = fake.calls.length;
  const known = await requestPasswordReset("owner@clinic.example", deps);
  const callsKnown = fake.calls.length - c0;
  const unknown = await requestPasswordReset("nobody@clinic.example", deps);
  const callsUnknown = fake.calls.length - c0 - callsKnown;
  assert.equal(known, undefined);
  assert.equal(unknown, undefined);
  // 알려진 이메일은 요청 1건·토큰 1건만 만든다. 모르는 이메일은 아무것도 만들지 않는다.
  assert.equal(resetReqs(fake.tables).length, 1);
  assert.equal(fake.tables.password_reset_tokens.length, 1);
  assert.equal(resetReqs(fake.tables)[0].requested_by ?? accountId, accountId);
  // 질의 횟수가 비슷해야 한다(타이밍 차이 최소화).
  assert.ok(Math.abs(callsUnknown - callsKnown) <= 1, `${callsKnown} vs ${callsUnknown}`);
  // 형식이 잘못된 입력도 던지지 않는다.
  await requestPasswordReset("", deps);
  await requestPasswordReset("%", deps);
  assert.equal(resetReqs(fake.tables).length, 1);
});

test("token stored only as hash", async () => {
  const { fake, deps, accountId } = await seedAccount();
  await requestPasswordReset("owner@clinic.example", deps);
  const [req] = resetReqs(fake.tables);
  const token = String((req.payload as { token: string }).token);
  assert.ok(token.length >= 32);
  const [row] = fake.tables.password_reset_tokens;
  assert.equal(row.token_hash, sha(token));
  assert.equal(row.account_id, accountId);
  assert.ok(!JSON.stringify(fake.tables.password_reset_tokens).includes(token));
  const ttl = new Date(String(row.expires_at)).getTime() - Date.now();
  assert.ok(ttl > 59 * 60_000 && ttl <= 3600_000, `ttl ${ttl}`);
});

test("valid token resets password exactly once", async () => {
  const { fake, deps } = await seedAccount();
  await requestPasswordReset("owner@clinic.example", deps);
  const token = String((resetReqs(fake.tables)[0].payload as { token: string }).token);
  assert.equal(await resetPassword(token, "brand-new-pass", deps), true);
  assert.ok(await bcrypt.compare("brand-new-pass", String(fake.tables.accounts[0].password_hash)));
  assert.equal(await resetPassword(token, "another-pass-1", deps), false);
  assert.ok(await bcrypt.compare("brand-new-pass", String(fake.tables.accounts[0].password_hash)));
});

test("expired or used token cannot reset", async () => {
  const { fake, deps, accountId } = await seedAccount();
  const past = new Date(Date.now() - 1000).toISOString();
  fake.tables.password_reset_tokens = [
    { id: "t1", account_id: accountId, token_hash: sha("expired-token"), expires_at: past, used_at: null },
    {
      id: "t2", account_id: accountId, token_hash: sha("used-token"),
      expires_at: new Date(Date.now() + 3600_000).toISOString(), used_at: new Date().toISOString(),
    },
  ];
  const before = String(fake.tables.accounts[0].password_hash);
  assert.equal(await resetPassword("expired-token", "brand-new-pass", deps), false);
  assert.equal(await resetPassword("used-token", "brand-new-pass", deps), false);
  assert.equal(await resetPassword("unknown-token", "brand-new-pass", deps), false);
  assert.equal(fake.tables.accounts[0].password_hash, before);
});

test("weak new password is rejected without consuming the token", async () => {
  const { fake, deps } = await seedAccount();
  await requestPasswordReset("owner@clinic.example", deps);
  const token = String((resetReqs(fake.tables)[0].payload as { token: string }).token);
  assert.equal(await resetPassword(token, "short", deps), false);
  assert.equal(fake.tables.password_reset_tokens[0].used_at ?? null, null);
  assert.equal(await resetPassword(token, "long-enough-pw", deps), true);
});

test("new request supersedes older open tokens; rapid repeats are throttled silently", async () => {
  const { fake, deps, accountId } = await seedAccount();
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  fake.tables.password_reset_tokens = [
    { id: "old", account_id: accountId, token_hash: sha("old"), expires_at: new Date(Date.now() + 3000_000).toISOString(), used_at: null, created_at: old },
  ];
  await requestPasswordReset("owner@clinic.example", deps);
  assert.notEqual(fake.tables.password_reset_tokens.find((r) => r.id === "old")!.used_at, null);
  assert.equal(await resetPassword("old", "brand-new-pass", deps), false);
  await requestPasswordReset("owner@clinic.example", deps); // 60초 안 재요청 → 조용히 무시
  assert.equal(resetReqs(fake.tables).length, 1);
});

test("failed queue insert does not leave a usable token", async () => {
  const ctx = setup({}, { failOn: [] });
  const { accountId } = await createClinicAccount(GOOD, ctx.deps);
  const failing = createFakeSupabase(ctx.fake.tables, {
    unique: UNIQUE,
    failOn: [{ table: "ops_requests", op: "insert" }],
  });
  await assert.rejects(requestPasswordReset("owner@clinic.example", { db: failing.client }));
  assert.equal((failing.tables.password_reset_tokens ?? []).length, 0);
  assert.ok(accountId);
});

test("signup and reset routes are public paths", () => {
  for (const p of ["/signup", "/reset-password", "/api/auth/signup", "/api/auth/password-reset"]) {
    assert.equal(isPublicPath(p), true, p);
  }
  assert.equal(isPublicPath("/api/brands/x/y"), false);
});
