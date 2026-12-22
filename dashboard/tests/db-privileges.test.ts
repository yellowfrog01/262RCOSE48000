import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { createMigratedDb } from "./fixtures/pglite-db";

/**
 * 앱은 anon 키를 쓰지 않고 service_role 로만 DB 에 닿는다. 0025 가 public 의 모든 표에 RLS 를 켜고
 * anon·authenticated 권한을 회수했다. 새 마이그레이션이 표를 만들면서 RLS 를 켜지 않거나
 * 공개 역할에 권한을 주면 이 시험이 실패한다(anon 키가 새면 계정 표까지 읽히는 구멍이 다시 생긴다).
 *
 * 함수 주의: 0025 의 `alter default privileges in schema public revoke execute on functions from public` 은
 * 효과가 없다(PUBLIC 실행 권한은 전역 기본값이라 스키마 단위로 회수되지 않는다 — Postgres 문서).
 * 새 함수를 만드는 마이그레이션은 0024·0025 처럼 직접
 * `revoke all on function … from public, anon, authenticated; grant execute … to service_role;` 를 써야 한다.
 */

let db: PGlite;

before(async () => {
  db = await createMigratedDb();
});

after(async () => {
  await db.close();
});

const OWN_OBJECT = "not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')";

async function names(sql: string): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(sql);
  return rows.map((row) => row.name).sort();
}

test("public 의 모든 표에 RLS 가 켜져 있다", async () => {
  const tables = await names(`
    select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') and ${OWN_OBJECT}`);
  assert.ok(tables.includes("accounts"), "표 목록을 읽지 못함");
  const open = await names(`
    select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity and ${OWN_OBJECT}`);
  assert.deepEqual(open, []);
});

test("anon·authenticated 는 표·뷰·시퀀스에 아무 권한이 없다", async () => {
  for (const role of ["anon", "authenticated"]) {
    const granted = await names(`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f') and ${OWN_OBJECT}
         and has_table_privilege('${role}', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')`);
    assert.deepEqual(granted, [], `${role} 에게 열린 표`);
    const sequences = await names(`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and ${OWN_OBJECT}
         -- WHERE 절 평가 순서는 보장되지 않아, 시퀀스가 아닌 행에 함수가 불리지 않게 CASE 로 감싼다
         and case when c.relkind = 'S' then has_sequence_privilege('${role}', c.oid, 'USAGE, SELECT, UPDATE') else false end`);
    assert.deepEqual(sequences, [], `${role} 에게 열린 시퀀스`);
  }
});

test("anon·authenticated 는 public 함수(/rpc)를 실행할 수 없다", async () => {
  for (const role of ["anon", "authenticated"]) {
    const callable = await names(`
      select p.oid::regprocedure::text as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
         and has_function_privilege('${role}', p.oid, 'EXECUTE')`);
    assert.deepEqual(callable, [], `${role} 가 부를 수 있는 함수`);
  }
});

test("service_role 은 계정 표와 시도 제한 함수를 그대로 쓴다", async () => {
  const { rows } = await db.query<{ table_ok: boolean; rpc_ok: boolean }>(`
    select has_table_privilege('service_role', 'public.accounts', 'SELECT, INSERT, UPDATE, DELETE') as table_ok,
           has_function_privilege('service_role', 'public.take_auth_attempt(text, text, text, integer, integer, integer)', 'EXECUTE') as rpc_ok`);
  assert.deepEqual(rows[0], { table_ok: true, rpc_ok: true });
});
