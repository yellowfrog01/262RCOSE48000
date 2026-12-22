/**
 * 공개 스키마 전체가 anon·authenticated 에게 닫혀 있는지 진짜 마이그레이션 위에서 본다.
 * service_role 경로는 createMigratedDb 가 service_role 로 돌리므로 다른 PGlite 시험 전부가 함께 증명한다.
 */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { createMigratedDb } from "./fixtures/pglite-db";

let db: PGlite;
before(async () => {
  db = await createMigratedDb();
  await db.exec("reset role");
});
after(async () => {
  await db.close();
});

const EXPOSED_BEFORE_0025 = [
  "accounts", "account_brand_access", "brands", "brand_settings", "competitors", "dismissed_competitors",
  "prompts", "prompt_results", "audit_runs", "run_metrics", "report_files",
];

test("every public table has row level security on", async () => {
  const { rows } = await db.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public' and not rowsecurity order by 1`,
  );
  assert.deepEqual(rows.map((row) => row.tablename), []);
  const { rows: all } = await db.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public'`,
  );
  const names = all.map((row) => row.tablename);
  for (const table of EXPOSED_BEFORE_0025) assert.ok(names.includes(table), `${table} 이 스키마에 있어야 한다`);
});

test("anon and authenticated hold no table, sequence or function privilege; service_role keeps tables", async () => {
  const { rows: tables } = await db.query<{ name: string }>(
    `select quote_ident(c.relname) as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')`,
  );
  assert.ok(tables.length > 20);
  for (const role of ["anon", "authenticated"]) {
    for (const { name } of tables) {
      for (const privilege of ["select", "insert", "update", "delete"]) {
        const { rows } = await db.query<{ ok: boolean }>(`select has_table_privilege($1, $2, $3) as ok`, [role, `public.${name}`, privilege]);
        assert.equal(rows[0].ok, false, `${role} ${privilege} ${name}`);
      }
    }
    const { rows: sequences } = await db.query<{ name: string }>(
      `select sequence_name as name from information_schema.sequences where sequence_schema = 'public'`,
    );
    for (const { name } of sequences) {
      const { rows } = await db.query<{ ok: boolean }>(`select has_sequence_privilege($1, $2, 'usage') as ok`, [role, `public.${name}`]);
      assert.equal(rows[0].ok, false, `${role} sequence ${name}`);
    }
    const { rows: functions } = await db.query<{ name: string }>(
      `select p.oid::regprocedure::text as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and has_function_privilege($1, p.oid, 'execute')`,
      [role],
    );
    assert.deepEqual(functions.map((row) => row.name), [], `${role} functions`);
  }
  for (const { name } of tables) {
    const { rows } = await db.query<{ ok: boolean }>(`select has_table_privilege('service_role', $1, 'select') as ok`, [`public.${name}`]);
    assert.equal(rows[0].ok, true, `service_role select ${name}`);
  }
});

test("anon really is refused on accounts", async () => {
  await db.exec("set role anon");
  try {
    await assert.rejects(db.query(`select * from public.accounts`), /permission denied/);
  } finally {
    await db.exec("reset role");
  }
});

test("a table created later by the migration owner is not granted to anon by default", async () => {
  await db.exec("create table public.future_probe (id int)");
  const { rows } = await db.query<{ ok: boolean }>(`select has_table_privilege('anon', 'public.future_probe', 'select') as ok`);
  assert.equal(rows[0].ok, false);
  await db.exec("drop table public.future_probe");
});
