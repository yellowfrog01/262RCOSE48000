// 최소 인메모리 Supabase 대역 — 네트워크·실DB 없이 쿼리 코드를 그대로 시험한다.
// 지원: insert/update/delete/select + eq·ilike·gt·gte·is·limit·maybeSingle·single·count(head).
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;
type DbError = { code: string; message: string };

export interface FakeOptions {
  /** table -> 유일 키 컬럼. "email" 은 소문자 비교(accounts_email_uniq 흉내). */
  unique?: Record<string, string[]>;
  /** 이 테이블·연산은 일반 오류로 실패시킨다. */
  failOn?: { table: string; op: "insert" | "update" | "delete" | "select" }[];
  /** 이 RPC 는 일반 오류로 실패시킨다. */
  failRpc?: string[];
}

export interface FakeSupabase {
  client: SupabaseClient;
  tables: Record<string, Row[]>;
  calls: string[];
}

function likeToRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "%") out += ".*";
    else if (ch === "_") out += ".";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

export function createFakeSupabase(
  seed: Record<string, Row[]> = {},
  options: FakeOptions = {},
): FakeSupabase {
  const tables: Record<string, Row[]> = {};
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => ({ ...r }));
  const calls: string[] = [];

  function table(name: string): Row[] {
    return (tables[name] ??= []);
  }

  function violatesUnique(name: string, row: Row, ignore?: Row): boolean {
    for (const col of options.unique?.[name] ?? []) {
      const norm = (v: unknown) => (col === "email" ? String(v ?? "").toLowerCase() : v);
      if (table(name).some((o) => o !== ignore && norm(o[col]) === norm(row[col]) && row[col] != null)) {
        return true;
      }
    }
    return false;
  }

  class Query implements PromiseLike<{ data: unknown; error: DbError | null; count?: number | null }> {
    private op: "select" | "insert" | "update" | "delete" | "upsert" = "select";
    private conflictCol = "id";
    private filters: Filter[] = [];
    private payload: Row[] = [];
    private returning = false;
    private head = false;
    private wantCount = false;
    private max = Infinity;
    private offset = 0;
    private mode: "many" | "maybe" | "single" = "many";
    constructor(private name: string) {}

    select(_cols?: string, opts?: { count?: string; head?: boolean }) {
      if (this.op === "select") this.returning = true;
      else this.returning = true;
      if (opts?.count) this.wantCount = true;
      if (opts?.head) this.head = true;
      return this;
    }
    insert(rows: Row | Row[]) {
      this.op = "insert";
      this.payload = (Array.isArray(rows) ? rows : [rows]).map((r) => ({ ...r }));
      return this;
    }
    upsert(rows: Row | Row[], opts?: { onConflict?: string }) {
      this.op = "upsert";
      this.payload = (Array.isArray(rows) ? rows : [rows]).map((r) => ({ ...r }));
      this.conflictCol = opts?.onConflict ?? "id";
      return this;
    }
    update(patch: Row) {
      this.op = "update";
      this.payload = [{ ...patch }];
      return this;
    }
    delete() {
      this.op = "delete";
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push((r) => r[col] === val);
      return this;
    }
    ilike(col: string, pattern: string) {
      const re = likeToRegex(pattern);
      this.filters.push((r) => re.test(String(r[col] ?? "")));
      return this;
    }
    gt(col: string, val: string) {
      this.filters.push((r) => r[col] != null && String(r[col]) > val);
      return this;
    }
    gte(col: string, val: string) {
      this.filters.push((r) => r[col] != null && String(r[col]) >= val);
      return this;
    }
    lt(col: string, val: string) {
      this.filters.push((r) => r[col] != null && String(r[col]) < val);
      return this;
    }
    in(col: string, vals: unknown[]) {
      this.filters.push((r) => vals.includes(r[col]));
      return this;
    }
    range(from: number, to: number) {
      this.offset = from;
      this.max = to - from + 1;
      return this;
    }
    is(col: string, val: null) {
      this.filters.push((r) => (r[col] ?? null) === val);
      return this;
    }
    limit(n: number) {
      this.max = n;
      return this;
    }
    maybeSingle() {
      this.mode = "maybe";
      return this;
    }
    single() {
      this.mode = "single";
      return this;
    }

    private run(): { data: unknown; error: DbError | null; count?: number | null } {
      calls.push(`${this.op}:${this.name}`);
      if (options.failOn?.some((f) => f.table === this.name && f.op === this.op)) {
        return { data: null, error: { code: "XX000", message: `injected ${this.op} failure` } };
      }
      const rows = table(this.name);
      let affected: Row[] = [];
      if (this.op === "insert") {
        for (const r of this.payload) {
          const row: Row = { id: randomUUID(), created_at: new Date().toISOString(), ...r };
          if (violatesUnique(this.name, row)) {
            return { data: null, error: { code: "23505", message: "duplicate key value" } };
          }
          rows.push(row);
          affected.push(row);
        }
      } else if (this.op === "upsert") {
        for (const r of this.payload) {
          const hit = rows.find((o) => o[this.conflictCol] === r[this.conflictCol]);
          if (hit) {
            Object.assign(hit, r);
            affected.push(hit);
          } else {
            const row: Row = { id: randomUUID(), created_at: new Date().toISOString(), ...r };
            rows.push(row);
            affected.push(row);
          }
        }
      } else if (this.op === "update") {
        affected = rows.filter((r) => this.filters.every((f) => f(r)));
        for (const r of affected) Object.assign(r, this.payload[0]);
      } else if (this.op === "delete") {
        affected = rows.filter((r) => this.filters.every((f) => f(r)));
        tables[this.name] = rows.filter((r) => !affected.includes(r));
      } else {
        affected = rows.filter((r) => this.filters.every((f) => f(r))).slice(this.offset, this.offset + this.max);
      }
      const count = this.wantCount ? affected.length : null;
      if (this.head) return { data: null, error: null, count };
      if (!this.returning && this.op !== "select") return { data: null, error: null, count };
      if (this.mode === "many") return { data: affected.map((r) => ({ ...r })), error: null, count };
      if (affected.length > 1 && this.mode === "single") {
        return { data: null, error: { code: "PGRST116", message: "multiple rows" } };
      }
      if (affected.length === 0) {
        return this.mode === "single"
          ? { data: null, error: { code: "PGRST116", message: "no rows" } }
          : { data: null, error: null, count };
      }
      return { data: { ...affected[0] }, error: null, count };
    }

    then<T1, T2>(
      onfulfilled?: ((v: { data: unknown; error: DbError | null; count?: number | null }) => T1 | PromiseLike<T1>) | null,
      onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ): PromiseLike<T1 | T2> {
      return Promise.resolve(this.run()).then(onfulfilled, onrejected);
    }
  }

  // 진짜 SQL 은 clinic-signup-limits·clinic-throttle 시험이 PGlite 로 본다. 여기는 같은 규칙의 흉내다.
  const rpcs: Record<string, (args: Row) => unknown> = {
    claim_signup_slot: ({ p_day, p_cap }) => {
      const rows = table("signup_daily_counters");
      const hit = rows.find((row) => row.day === p_day);
      if (Number(hit?.count ?? 0) >= Number(p_cap)) return -1;
      if (hit) {
        hit.count = Number(hit.count) + 1;
        return hit.count;
      }
      rows.push({ day: p_day, count: 1, alert_sent_at: null });
      return 1;
    },
    take_auth_attempt: ({ p_kind, p_ip_hash, p_account_hash, p_ip_limit, p_account_limit, p_window_seconds }) => {
      const since = new Date(Date.now() - Number(p_window_seconds) * 1000).toISOString();
      const rows = table("auth_attempts");
      const used = (scope: string, key: unknown) =>
        rows.filter((r) => r.kind === p_kind && r.scope === scope && r.key_hash === key && String(r.created_at) >= since).length;
      if (used("ip", p_ip_hash) >= Number(p_ip_limit) || used("account", p_account_hash) >= Number(p_account_limit)) return null;
      const attemptId = randomUUID();
      const created = new Date().toISOString();
      rows.push(
        { id: randomUUID(), attempt_id: attemptId, kind: p_kind, scope: "ip", key_hash: p_ip_hash, created_at: created },
        { id: randomUUID(), attempt_id: attemptId, kind: p_kind, scope: "account", key_hash: p_account_hash, created_at: created },
      );
      return attemptId;
    },
  };

  function rpc(name: string, args: Row) {
    calls.push(`rpc:${name}`);
    const run = () => {
      if (options.failRpc?.includes(name) || !rpcs[name]) {
        return { data: null, error: { code: "XX000", message: `injected rpc failure: ${name}` } };
      }
      return { data: rpcs[name](args), error: null };
    };
    return { then: (ok: (value: unknown) => unknown, fail?: (reason: unknown) => unknown) => Promise.resolve().then(run).then(ok, fail) };
  }

  const client = { from: (name: string) => new Query(name), rpc } as unknown as SupabaseClient;
  return { client, tables, calls };
}
