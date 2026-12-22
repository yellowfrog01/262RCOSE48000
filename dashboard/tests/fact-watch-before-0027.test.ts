/**
 * AI 오답 감시 1c — 0027 을 아직 적용하지 않은 DB. 이 화면은 안내 문구로 떨어지고, 다른 화면의 로더는 그대로 돈다.
 * (supabase 클라이언트가 프로세스당 하나라 0027 적용 DB 시험과 파일을 나눴다.)
 */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PGlite } from "@electric-sql/pglite";
import { callRoute } from "./fixtures/route-call";
import { createMigratedDb } from "./fixtures/pglite-db";
import { PostgrestBridge } from "./fixtures/postgrest-bridge";
import { FactWatchView } from "../components/clinic/FactWatchView";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const SLUG = "c_tt12ab34";
let db: PGlite;
let bridge: PostgrestBridge;
let adminCookie = "";
const SAVED_ENV = { ...process.env };

before(async () => {
  db = await createMigratedDb({ before: "0027" });
  bridge = new PostgrestBridge(db);
  const url = await bridge.listen();
  Object.assign(process.env, {
    SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: "fact-watch-service-role",
    SESSION_SECRET: "fact-watch-secret-fact-watch-secret-1",
    DATA_BACKEND: "db",
  });
  const { signSession, SESSION_COOKIE } = await import("../lib/auth");
  const { rows } = await db.query<{ id: string }>(
    `insert into public.accounts (email, password_hash, is_admin) values ('ops@clinic.test', 'x', true) returning id`);
  adminCookie = `${SESSION_COOKIE}=${await signSession({ sub: rows[0].id, email: "ops@clinic.test", brand: null, admin: true, brands: [] })}`;
  await db.query(`insert into public.brand_onboarding (brand_slug, display_name, status, version) values ($1, '튼튼피부과의원', 'live', 2)`, [SLUG]);
});

after(async () => {
  for (const key of Object.keys(process.env)) if (!(key in SAVED_ENV)) delete process.env[key];
  Object.assign(process.env, SAVED_ENV);
  await bridge.close();
  await db.close();
});

test("표가 없으면 not_ready 이고 화면은 안내 문구만 보인다", async () => {
  const { rows } = await db.query(`select to_regclass('public.ai_fact_checks') as t`);
  assert.equal((rows[0] as { t: unknown }).t, null, "0027 이 정말 빠져 있다");
  const { loadFactWatch } = await import("../lib/clinic/fact-watch");
  const data = await loadFactWatch(SLUG);
  assert.deepEqual(data, { availability: "not_ready" });
  const html = renderToStaticMarkup(React.createElement(FactWatchView, { brand: SLUG, data }));
  assert.match(html, /아직 준비되지 않았습니다\(마이그레이션 0027 적용 필요\)/);
});

test("쓰기 라우트는 503 not_ready 로 답하고 아무것도 바꾸지 않는다", async () => {
  const put = await callRoute({
    route: "brands/[brand]/fact-watch/operator-facts", method: "PUT", params: { brand: SLUG }, cookie: adminCookie,
    body: { expected_facts: {}, facts: { phone: ["02-123-4567"] } }, // 작업 F(F9): 요청 꼴이 version → expected_facts
  });
  assert.equal(put.status, 503, JSON.stringify(put.body));
  assert.equal((put.body as { error: string }).error, "fact_watch_not_ready");
  const dismiss = await callRoute({
    route: "brands/[brand]/fact-watch/dismissals", method: "POST", params: { brand: SLUG }, cookie: adminCookie,
    body: { finding_key: "9d7c4e575763d69a" },
  });
  assert.equal(dismiss.status, 503);
  const { rows } = await db.query<{ version: number }>(`select version from public.brand_onboarding where brand_slug = $1`, [SLUG]);
  assert.equal(rows[0].version, 2);
});

test("다른 화면의 로더는 영향받지 않는다", async () => {
  const { getOnboardingState } = await import("../lib/onboarding");
  const state = await getOnboardingState(SLUG);
  assert.equal(state?.status, "live");
  assert.equal(state?.version, 2);
  const { loadClinicContentViews } = await import("../lib/clinic/content-confirm");
  const { getServiceClient } = await import("../lib/supabase");
  const views = await loadClinicContentViews(SLUG, getServiceClient());
  assert.ok(Array.isArray(views.views));
  assert.notEqual(views.unavailable, true);
});
