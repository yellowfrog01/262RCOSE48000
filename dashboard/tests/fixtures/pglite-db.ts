import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * 실제 마이그레이션을 전부 적용한 메모리 Postgres. Supabase 전용 부분(역할, pgcrypto)만 대신한다.
 * 트리거·RPC·제약은 대역이 아니라 진짜이므로, 저장소 대역이 숨기는 SQL 오류를 잡는다.
 * 마이그레이션 뒤에는 앱과 같은 service_role 로 돈다. 권한을 잘못 회수하면 이 위의 모든 시험이 실패한다.
 */
export async function createMigratedDb(options: { before?: string } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
  `);
  const dir = path.join(__dirname, "..", "..", "supabase", "migrations");
  // before: 이 이름(예: "0028")보다 앞선 마이그레이션만 올린다 — 적용 전 상태·과거 글 채우기 시험용.
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".sql") && (!options.before || name < options.before))
    .sort();
  for (const file of files) {
    const sql = fs
      .readFileSync(path.join(dir, file), "utf8")
      .replace(/create extension if not exists pgcrypto;/gi, ""); // gen_random_uuid 는 내장이다
    try {
      await db.exec(sql);
    } catch (error) {
      throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await db.exec("set role service_role");
  return db;
}

interface Result {
  data: unknown;
  error: { message: string; code?: string } | null;
}

function plain<T>(rows: T): T {
  return JSON.parse(JSON.stringify(rows)) as T; // 날짜를 PostgREST 처럼 문자열로
}

/** 저장소 함수가 쓰는 만큼만 흉내 낸 supabase-js. 컬럼·인자 이름은 진짜 DB 가 검사한다. */
class Query implements PromiseLike<Result> {
  private filters: Array<[string, unknown]> = [];
  private columns = "*";
  private mode: "many" | "one" | "maybe" = "many";
  private orderBy: string | null = null;
  private max: number | null = null;
  private skip: number | null = null;

  constructor(
    private readonly db: PGlite,
    private readonly table: string,
    private readonly action: "select" | "insert" | "update",
    private readonly row?: Record<string, unknown>,
  ) {}

  select(columns: string) {
    this.columns = columns;
    return this;
  }
  eq(column: string, value: unknown) {
    this.filters.push([column, value]);
    return this;
  }
  /** 값 목록 중 하나. where 절에서 `= any($n)` 으로 바꾼다. */
  in(column: string, values: readonly unknown[]) {
    this.filters.push([column, { __in: [...values] }]);
    return this;
  }
  range(from: number, to: number) {
    this.skip = from;
    this.max = to - from + 1;
    return this;
  }
  order(column: string, options?: { ascending?: boolean }) {
    this.orderBy = `${column} ${options?.ascending === false ? "desc" : "asc"}`;
    return this;
  }
  limit(count: number) {
    this.max = count;
    return this;
  }
  single() {
    this.mode = "one";
    return this;
  }
  maybeSingle() {
    this.mode = "maybe";
    return this;
  }
  then<A, B>(ok?: (value: Result) => A | PromiseLike<A>, fail?: (reason: unknown) => B | PromiseLike<B>) {
    return this.run().then(ok, fail);
  }

  private async run(): Promise<Result> {
    try {
      let sql: string;
      let params: unknown[];
      if (this.action === "update") {
        const keys = Object.keys(this.row!);
        params = keys.map((key) => this.row![key]);
        const set = keys.map((key, i) => `${key} = $${i + 1}`).join(", ");
        const where = this.filters.map(([column], i) => `${column} = $${keys.length + i + 1}`).join(" and ");
        params.push(...this.filters.map(([, value]) => value));
        sql = `update public.${this.table} set ${set}${where ? ` where ${where}` : ""} returning ${this.columns}`;
      } else if (this.action === "insert") {
        const keys = Object.keys(this.row!);
        params = keys.map((key) => this.row![key]);
        sql = `insert into public.${this.table} (${keys.join(",")}) values (${keys.map((_, i) => `$${i + 1}`).join(",")}) returning ${this.columns}`;
      } else {
        const isIn = (value: unknown): value is { __in: unknown[] } =>
          Boolean(value && typeof value === "object" && "__in" in (value as object));
        params = this.filters.map(([, value]) => (isIn(value) ? value.__in : value));
        const where = this.filters
          .map(([column, value], i) => (isIn(value) ? `${column} = any($${i + 1})` : `${column} = $${i + 1}`))
          .join(" and ");
        sql = `select ${this.columns} from public.${this.table}${where ? ` where ${where}` : ""}${this.orderBy ? ` order by ${this.orderBy}` : ""}${this.max !== null ? ` limit ${this.max}` : ""}${this.skip !== null ? ` offset ${this.skip}` : ""}`;
      }
      const rows = plain((await this.db.query(sql, params)).rows);
      return { data: this.mode === "many" ? rows : (rows[0] ?? null), error: null };
    } catch (error) {
      return { data: null, error: error as Result["error"] };
    }
  }
}

class RpcQuery implements PromiseLike<Result> {
  private columns: string | null = null;
  private first = false;

  constructor(
    private readonly db: PGlite,
    private readonly name: string,
    private readonly args: Record<string, unknown>,
  ) {}

  select(columns: string) {
    this.columns = columns;
    return this;
  }
  single() {
    this.first = true;
    return this;
  }
  then<A, B>(ok?: (value: Result) => A | PromiseLike<A>, fail?: (reason: unknown) => B | PromiseLike<B>) {
    return this.run().then(ok, fail);
  }

  private async run(): Promise<Result> {
    try {
      const keys = Object.keys(this.args);
      const named = keys.map((key, i) => `${key} => $${i + 1}`).join(", ");
      const { rows } = await this.db.query<Record<string, unknown>>(
        `select ${this.columns ?? "*"} from public.${this.name}(${named})`,
        keys.map((key) => this.args[key]),
      );
      const out = plain(rows);
      if (this.columns === null && out.length === 1 && this.name in out[0]) {
        return { data: out[0][this.name], error: null };
      }
      return { data: this.first ? (out[0] ?? null) : out, error: null };
    } catch (error) {
      return { data: null, error: error as Result["error"] };
    }
  }
}

export function supabaseOver(db: PGlite): SupabaseClient {
  return {
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => new Query(db, table, "insert", row),
      update: (row: Record<string, unknown>) => new Query(db, table, "update", row),
      select: (columns: string) => new Query(db, table, "select").select(columns),
    }),
    rpc: (name: string, args: Record<string, unknown>) => new RpcQuery(db, name, args),
  } as unknown as SupabaseClient;
}
