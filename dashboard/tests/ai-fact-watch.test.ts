/**
 * AI 오답 감시 1a — 마이그레이션 0027(표·권한)과 온보딩 새 조사 항목(phone·hours·staff)의 흐름.
 * db-privileges.test.ts 가 이 작업 트리에 없어 0027 의 권한을 여기서 직접 검사한다.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PGlite } from "@electric-sql/pglite";
import { createMigratedDb } from "./fixtures/pglite-db";
import { OnboardingForm } from "../components/onboarding/OnboardingForm";
import { clinicInfoRows } from "../lib/clinic/info-summary";
import {
  CustomerAnswersSchema,
  ResearchPayloadSchema,
  type OnboardingView,
  type ResearchPayload,
} from "../lib/onboarding/contracts";
import { buildBrandConfig, buildFactbookPayload, resolveFinalItems } from "../lib/onboarding/generate";

// 컴포넌트는 고전 JSX 변환으로 컴파일된다(다른 렌더 시험과 같은 처리).
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const MIGRATION = fs.readFileSync(
  path.join(__dirname, "..", "supabase", "migrations", "0027_ai_fact_watch.sql"),
  "utf8",
);

// ---------------------------------------------------------------- 마이그레이션 0027

test("0027 머리말·권한 규칙", () => {
  assert.match(MIGRATION, /^-- .*\(2026-11-16\)/);
  assert.match(MIGRATION, /적용:/);
  for (const table of ["ai_fact_checks", "ai_fact_dismissals"]) {
    assert.match(MIGRATION, new RegExp(`alter table public\\.${table} enable row level security;`));
    assert.match(MIGRATION, new RegExp(`revoke all on table public\\.${table} from anon, authenticated;`));
    assert.match(MIGRATION, new RegExp(`grant all on table public\\.${table} to service_role;`));
  }
  assert.ok(!/create (or replace )?function/i.test(MIGRATION), "새 함수 없음(있으면 revoke/grant 규칙 필요)");
  assert.ok(!/spend_ledger/.test(MIGRATION.split("\n").filter((l) => !l.startsWith("--")).join("\n")),
    "spend_ledger.stage 에는 제약이 없어 손대지 않는다");
});

describe("0027 이 PGlite 에 올라간다", () => {
  let db: PGlite;
  before(async () => {
    db = await createMigratedDb();
  });
  after(async () => {
    await db.close();
  });

  test("새 표의 RLS 와 anon·authenticated 무권한, service_role 권한", async () => {
    await db.exec("reset role");
    try {
      for (const table of ["ai_fact_checks", "ai_fact_dismissals"]) {
        const { rows } = await db.query<{ rowsecurity: boolean }>(
          `select rowsecurity from pg_tables where schemaname = 'public' and tablename = $1`, [table]);
        assert.equal(rows[0]?.rowsecurity, true, `${table} RLS`);
        for (const role of ["anon", "authenticated"]) {
          for (const privilege of ["select", "insert", "update", "delete"]) {
            const { rows: p } = await db.query<{ ok: boolean }>(
              `select has_table_privilege($1, $2, $3) as ok`, [role, `public.${table}`, privilege]);
            assert.equal(p[0].ok, false, `${role} ${privilege} ${table}`);
          }
        }
        const { rows: s } = await db.query<{ ok: boolean }>(
          `select has_table_privilege('service_role', $1, 'insert') as ok`, [`public.${table}`]);
        assert.equal(s[0].ok, true);
      }
    } finally {
      await db.exec("set role service_role");
    }
  });

  test("ai_fact_checks 기본값·제약·updated_at", async () => {
    await db.query(`insert into public.ai_fact_checks (brand_slug, run_id) values ('c_x', 'r1')`);
    const { rows } = await db.query<Record<string, unknown>>(
      `select status, attempts, claims, findings, cost_usd::text as cost, reference_snapshot from public.ai_fact_checks
        where brand_slug = 'c_x' and run_id = 'r1'`);
    assert.deepEqual(rows[0], { status: "pending", attempts: 0, claims: [], findings: [], cost: "0.0000", reference_snapshot: null });
    await assert.rejects(db.query(`insert into public.ai_fact_checks (brand_slug, run_id) values ('c_x', 'r1')`), /duplicate|unique/);
    await assert.rejects(
      db.query(`insert into public.ai_fact_checks (brand_slug, run_id, status) values ('c_x', 'r2', 'running')`), /check/);
    await assert.rejects(
      db.query(`insert into public.ai_fact_checks (brand_slug, run_id, findings) values ('c_x', 'r3', '{}')`), /check/);
    await db.query(
      `update public.ai_fact_checks set status = 'done', findings = $1::jsonb, reference_hash = 'h', attempts = 1
        where brand_slug = 'c_x' and run_id = 'r1'`,
      [JSON.stringify([{ finding_key: "0123456789abcdef", verdict: "wrong" }])]);
    const { rows: done } = await db.query<{ status: string; touched: boolean }>(
      `select status, updated_at >= created_at as touched from public.ai_fact_checks where run_id = 'r1'`);
    assert.deepEqual(done[0], { status: "done", touched: true });
  });

  test("ai_fact_dismissals 키 형식", async () => {
    await db.query(`insert into public.ai_fact_dismissals (brand_slug, finding_key, note) values ('c_x', '0123456789abcdef', '고객 확인')`);
    await assert.rejects(
      db.query(`insert into public.ai_fact_dismissals (brand_slug, finding_key) values ('c_x', 'not-a-key')`), /check/);
  });

  test("brand_onboarding.operator_facts 는 기본 {} 이고 객체만 받는다", async () => {
    await db.query(`insert into public.brand_onboarding (brand_slug, display_name) values ('c_of', '시험의원')`);
    const { rows } = await db.query<{ operator_facts: unknown }>(
      `select operator_facts from public.brand_onboarding where brand_slug = 'c_of'`);
    assert.deepEqual(rows[0].operator_facts, {});
    await db.query(`update public.brand_onboarding set operator_facts = $1::jsonb where brand_slug = 'c_of'`,
      [JSON.stringify({ phone: ["02-123-4567"], branch: ["강남점"] })]);
    await assert.rejects(
      db.query(`update public.brand_onboarding set operator_facts = '[]'::jsonb where brand_slug = 'c_of'`), /check/);
  });

  test("다시 실행해도 같다(멱등)", async () => {
    await db.exec("reset role");
    try {
      await db.exec(MIGRATION);
    } finally {
      await db.exec("set role service_role");
    }
  });
});

// ---------------------------------------------------------------- 온보딩 새 조사 항목

const item = (key: string, label: string, status: "confirmed" | "not_found", ...value: string[]) => ({
  key, label, status, value, sources: [], note: "",
});

function research(withNew: boolean): ResearchPayload {
  const items = [
    item("url", "진단 대상 URL", "confirmed", "https://clinic.example/"),
    item("region", "지역", "confirmed", "서울 강남구"),
    item("specialty", "진료과목", "confirmed", "피부과"),
    item("address", "정확한 주소", "confirmed", "서울 강남구 테헤란로 123"),
    item("products", "핵심 제품/서비스", "confirmed", "여드름 치료"),
  ];
  if (withNew) {
    items.push(
      item("phone", "대표 전화", "confirmed", "02-123-4567"),
      item("hours", "진료시간·휴진일", "confirmed", "평일 10:00~19:00", "일요일·공휴일 휴진"),
      item("staff", "의료진", "not_found"),
    );
  }
  return ResearchPayloadSchema.parse({ business_type: "hyperlocal", items });
}

function view(partial: Partial<OnboardingView> = {}): OnboardingView {
  return {
    brand_slug: "c_ab12cd34",
    display_name: "예시피부과",
    status: "awaiting_customer",
    business_type: "hyperlocal",
    research: research(true),
    research_started_at: null,
    research_error: null,
    customer_answers: CustomerAnswersSchema.parse({}),
    submitted_at: null,
    measurement_design: null,
    confirmed_at: null,
    prompts_review_started_at: null,
    prompts_approval_mode: null,
    prompts_approved_at: null,
    prompts_locked_at: null,
    version: 1,
    updated_at: null,
    ...partial,
  };
}

test("새 key 는 조사 결과 스키마와 고객 답변을 그대로 통과한다", () => {
  const state = view({
    customer_answers: CustomerAnswersSchema.parse({
      items: [{ key: "staff", resolution: "answered", value: ["홍길동 대표원장"] }],
    }),
  });
  const finals = resolveFinalItems(state.research, state.customer_answers);
  assert.deepEqual(finals.get("phone"), ["02-123-4567"]);
  assert.deepEqual(finals.get("hours"), ["평일 10:00~19:00", "일요일·공휴일 휴진"]);
  assert.deepEqual(finals.get("staff"), ["홍길동 대표원장"]);
});

test("새 항목은 팩트북·brand_config 에 들어가지 않는다(현재 동작 고정)", () => {
  const withNew = view();
  const without = view({ research: research(false) });
  const fb = buildFactbookPayload(withNew);
  const text = JSON.stringify(fb);
  assert.ok(!text.includes("02-123-4567"), "전화는 팩트북에 없다");
  assert.ok(!text.includes("10:00~19:00"), "진료시간은 팩트북에 없다");
  assert.deepEqual(fb, buildFactbookPayload(without));
  assert.deepEqual(buildBrandConfig(withNew), buildBrandConfig(without));
});

test("병원 정보 요약은 새 항목을 일반 항목처럼 보여 주고, 옛 병원(항목 없음)도 깨지지 않는다", () => {
  const rows = clinicInfoRows(view());
  const byLabel = new Map(rows.map((row) => [row.label, row.values]));
  assert.deepEqual(byLabel.get("대표 전화"), ["02-123-4567"]);
  assert.deepEqual(byLabel.get("진료시간·휴진일"), ["평일 10:00~19:00", "일요일·공휴일 휴진"]);
  assert.ok(!byLabel.has("의료진"), "확인 안 된 항목은 값이 없어 줄이 없다");
  const old = clinicInfoRows(view({ research: research(false), status: "live" }));
  assert.ok(old.length > 0);
  assert.ok(!old.some((row) => row.label === "대표 전화"));
});

test("고객 확인 화면은 새 key 를 일반 항목으로 그린다(확인된 것은 확인 칸, 못 찾은 것은 빈칸 질문)", () => {
  const html = renderToStaticMarkup(React.createElement(OnboardingForm, { brand: "c_ab12cd34", state: view() }));
  assert.ok(html.includes("대표 전화"));
  assert.ok(html.includes("02-123-4567"));
  assert.ok(html.includes("진료시간·휴진일"));
  assert.ok(html.includes("의료진"));
  const old = renderToStaticMarkup(
    React.createElement(OnboardingForm, { brand: "c_ab12cd34", state: view({ research: research(false) }) }));
  assert.ok(!old.includes("대표 전화"));
});
