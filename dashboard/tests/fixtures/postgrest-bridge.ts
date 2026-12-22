/**
 * 진짜 HTTP 로 받는 PostgREST·Storage 흉내 — 뒤는 마이그레이션을 전부 적용한 PGlite 다.
 *
 * supabase-js 와 Python(requests) 이 운영과 같은 요청을 그대로 보낸다. 그래서 필터 문법, 컬럼 이름, 타입 변환,
 * 트리거, RPC, 제약은 대역이 아니라 진짜 SQL 이 판단한다. 흉내 낸 것은 HTTP 를 SQL 로 옮기는 부분뿐이며,
 * RLS 는 재현하지 않는다(service_role 과 같은 권한으로 돈다. 진짜 Supabase 확인은 출시 점검표).
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";

type Row = Record<string, unknown>;

class PgrstError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const SQLSTATE_STATUS: Record<string, number> = {
  "23505": 409,
  "23503": 409,
  "23514": 400,
  "23502": 400,
  "22P02": 400,
  "42703": 400,
  "42P01": 404,
  P0001: 400,
};

function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new PgrstError(400, "PGRST100", `bad identifier: ${name}`);
  return `"${name}"`;
}

/** 맨 바깥 쉼표로 나눈다. 괄호와 큰따옴표 안은 나누지 않는다. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted && ch === "\\") {
      cur += ch + (text[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (!quoted) {
      if (ch === "(") depth += 1;
      if (ch === ")") depth -= 1;
      if (ch === "," && depth === 0) {
        parts.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\(.)/g, "$1");
  return v;
}

interface Embed {
  table: string;
  inner: boolean;
  select: Selection;
}
interface Selection {
  star: boolean;
  columns: Array<{ alias: string; column: string }>;
  embeds: Embed[];
}

function parseSelect(text: string | null): Selection {
  const out: Selection = { star: false, columns: [], embeds: [] };
  if (!text || text.trim() === "*") return { ...out, star: true };
  for (const raw of splitTop(text.replace(/\s+/g, ""))) {
    const open = raw.indexOf("(");
    if (open > 0 && raw.endsWith(")")) {
      const head = raw.slice(0, open).split(":").pop() as string;
      const [table, ...hints] = head.split("!");
      out.embeds.push({ table, inner: hints.includes("inner"), select: parseSelect(raw.slice(open + 1, -1)) });
    } else if (raw === "*") {
      out.star = true;
    } else {
      const [alias, column] = raw.includes(":") ? raw.split(":") : [raw, raw];
      out.columns.push({ alias, column: column.split("::")[0] });
    }
  }
  return out;
}

class Sql {
  params: unknown[] = [];
  bind(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }
}

const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns", "apikey"]);

export class PostgrestBridge {
  private columnTypes = new Map<string, Map<string, string>>();
  private server: http.Server | null = null;
  readonly storageDir: string;
  /** /anthropic 로 오는 요청. 시험이 답을 정한다. */
  anthropic: ((body: Row) => Row | Promise<Row>) | null = null;
  /** 그 밖의 경로(시험 전용 제어 등). 처리했으면 true. */
  extra: ((req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: Buffer) => Promise<boolean>) | null = null;
  readonly requests: string[] = [];

  constructor(readonly db: PGlite) {
    this.storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "clinic-e2e-storage-"));
  }

  private async types(table: string): Promise<Map<string, string>> {
    let known = this.columnTypes.get(table);
    if (!known) {
      const { rows } = await this.db.query<{ attname: string; t: string }>(
        `select a.attname, format_type(a.atttypid, a.atttypmod) as t
           from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = $1 and a.attnum > 0 and not a.attisdropped`,
        [table],
      );
      if (!rows.length) throw new PgrstError(404, "PGRST205", `table not found: ${table}`);
      known = new Map(rows.map((r) => [r.attname, r.t]));
      this.columnTypes.set(table, known);
    }
    return known;
  }

  /** `col.op.value` 또는 `op.value` 를 SQL 조건으로. 값은 PostgREST 처럼 컬럼 타입으로 변환한다. */
  private condition(sql: Sql, types: Map<string, string>, column: string, spec: string, alias = "t"): string {
    const type = types.get(column);
    if (!type) throw new PgrstError(400, "42703", `column ${column} does not exist`);
    const col = `${alias}.${ident(column)}`;
    const not = spec.startsWith("not.");
    const body = not ? spec.slice(4) : spec;
    const dot = body.indexOf(".");
    const op = body.slice(0, dot);
    const raw = body.slice(dot + 1);
    const cast = (value: string) => `(${sql.bind(value)}::text)::${type}`;
    let out: string;
    switch (op) {
      case "eq": out = `${col} = ${cast(raw)}`; break;
      case "neq": out = `${col} <> ${cast(raw)}`; break;
      case "gt": out = `${col} > ${cast(raw)}`; break;
      case "gte": out = `${col} >= ${cast(raw)}`; break;
      case "lt": out = `${col} < ${cast(raw)}`; break;
      case "lte": out = `${col} <= ${cast(raw)}`; break;
      case "like": out = `${col}::text like ${sql.bind(raw.replace(/\*/g, "%"))}`; break;
      case "ilike": out = `${col}::text ilike ${sql.bind(raw.replace(/\*/g, "%"))}`; break;
      case "is":
        if (!["null", "true", "false"].includes(raw)) throw new PgrstError(400, "PGRST100", `bad is value: ${raw}`);
        out = `${col} is ${raw}`;
        break;
      case "in": {
        if (!raw.startsWith("(") || !raw.endsWith(")")) throw new PgrstError(400, "PGRST100", `bad in value: ${raw}`);
        const items = splitTop(raw.slice(1, -1)).map(unquote);
        out = items.length ? `${col} in (${items.map(cast).join(",")})` : "false";
        break;
      }
      default:
        throw new PgrstError(400, "PGRST100", `unknown operator: ${op}`);
    }
    return not ? `not (${out})` : out;
  }

  /** `or(a.eq.1,and(b.lt.2,c.is.null))` 또는 `col.op.value` 하나. */
  private logic(sql: Sql, types: Map<string, string>, expr: string): string {
    for (const word of ["or", "and"]) {
      if (expr.startsWith(`${word}(`) && expr.endsWith(")")) {
        const inner = splitTop(expr.slice(word.length + 1, -1)).map((e) => this.logic(sql, types, e));
        return `(${inner.join(` ${word} `)})`;
      }
    }
    const dot = expr.indexOf(".");
    return this.condition(sql, types, expr.slice(0, dot), expr.slice(dot + 1));
  }

  private async where(sql: Sql, table: string, url: URL): Promise<string> {
    const types = await this.types(table);
    const parts: string[] = [];
    for (const [key, value] of url.searchParams) {
      if (RESERVED.has(key) || key.includes(".")) continue;
      if (key === "or" || key === "and") parts.push(this.logic(sql, types, `${key}${value}`));
      else parts.push(this.condition(sql, types, key, value));
    }
    for (const [key, value] of url.searchParams) {
      if (!key.includes(".") || key === "order" || key.endsWith(".order")) continue;
      const [rel, column] = key.split(".");
      const link = await this.relation(table, rel);
      const relTypes = await this.types(rel);
      parts.push(
        `exists (select 1 from public.${ident(rel)} e where ${link.on("t", "e")} and ${this.condition(sql, relTypes, column, value, "e")})`,
      );
    }
    return parts.length ? ` where ${parts.join(" and ")}` : "";
  }

  private orderBy(url: URL, types: Map<string, string>): string {
    const order = url.searchParams.get("order");
    if (!order) return "";
    const terms = order.split(",").map((term) => {
      const [column, ...mods] = term.split(".");
      if (!types.has(column)) throw new PgrstError(400, "42703", `column ${column} does not exist`);
      const dir = mods.includes("desc") ? "desc" : "asc";
      const nulls = mods.includes("nullsfirst") ? " nulls first" : mods.includes("nullslast") ? " nulls last" : "";
      return `t.${ident(column)} ${dir}${nulls}`;
    });
    return ` order by ${terms.join(", ")}`;
  }

  private async relation(table: string, rel: string): Promise<{ on: (a: string, b: string) => string; many: boolean }> {
    const { rows } = await this.db.query<{ src: string; dst: string; own: boolean }>(
      `select (select attname from pg_attribute where attrelid = con.conrelid and attnum = con.conkey[1]) as src,
              (select attname from pg_attribute where attrelid = con.confrelid and attnum = con.confkey[1]) as dst,
              con.conrelid = $1::regclass as own
         from pg_constraint con
        where con.contype = 'f'
          and ((con.conrelid = $1::regclass and con.confrelid = $2::regclass)
            or (con.conrelid = $2::regclass and con.confrelid = $1::regclass))`,
      [`public.${table}`, `public.${rel}`],
    );
    const hit = rows[0];
    if (!hit) throw new PgrstError(400, "PGRST200", `no relationship ${table} -> ${rel}`);
    return hit.own
      ? { on: (a, b) => `${a}.${ident(hit.src)} = ${b}.${ident(hit.dst)}`, many: false }
      : { on: (a, b) => `${a}.${ident(hit.dst)} = ${b}.${ident(hit.src)}`, many: true };
  }

  private async project(alias: string, table: string, selection: Selection): Promise<{ sql: string; inner: string[] }> {
    const types = await this.types(table);
    const fields: string[] = [];
    if (selection.star) fields.push(`to_jsonb(${alias})`);
    const pairs: string[] = [];
    for (const { alias: name, column } of selection.columns) {
      if (!types.has(column)) throw new PgrstError(400, "42703", `column ${table}.${column} does not exist`);
      pairs.push(`'${name}', ${alias}.${ident(column)}`);
    }
    const inner: string[] = [];
    let depth = 0;
    for (const embed of selection.embeds) {
      depth += 1;
      const link = await this.relation(table, embed.table);
      const sub = `${alias}_e${depth}`;
      const projected = await this.project(sub, embed.table, embed.select);
      const value = link.many
        ? `coalesce((select jsonb_agg(${projected.sql}) from public.${ident(embed.table)} ${sub} where ${link.on(alias, sub)}), '[]'::jsonb)`
        : `(select ${projected.sql} from public.${ident(embed.table)} ${sub} where ${link.on(alias, sub)} limit 1)`;
      pairs.push(`'${embed.table}', ${value}`);
      if (embed.inner) inner.push(`exists (select 1 from public.${ident(embed.table)} ${sub} where ${link.on(alias, sub)})`);
    }
    if (pairs.length) fields.push(`jsonb_build_object(${pairs.join(", ")})`);
    return { sql: fields.length ? fields.join(" || ") : "'{}'::jsonb", inner };
  }

  private async returning(table: string, url: URL, prefer: string, written: Row[]): Promise<Row[] | null> {
    if (!prefer.includes("return=representation")) return null;
    const selection = parseSelect(url.searchParams.get("select"));
    if (selection.star && !selection.columns.length && !selection.embeds.length) return written;
    const types = await this.types(table);
    const pick = selection.columns.filter((c) => !types.has(c.column));
    if (pick.length) throw new PgrstError(400, "42703", `column ${pick[0].column} does not exist`);
    return written.map((row) => {
      const out: Row = selection.star ? { ...row } : {};
      for (const { alias, column } of selection.columns) out[alias] = row[column];
      return out;
    });
  }

  private async handleTable(method: string, table: string, url: URL, prefer: string, body: unknown): Promise<{ rows: Row[] | null; count?: number }> {
    const types = await this.types(table);
    if (method === "GET" || method === "HEAD") {
      const selection = parseSelect(url.searchParams.get("select"));
      const sql = new Sql();
      const projected = await this.project("t", table, selection);
      let where = await this.where(sql, table, url);
      if (projected.inner.length) {
        where = where ? `${where} and ${projected.inner.join(" and ")}` : ` where ${projected.inner.join(" and ")}`;
      }
      const limit = url.searchParams.get("limit");
      const offset = url.searchParams.get("offset");
      const text = `select ${projected.sql} as row from public.${ident(table)} t${where}${this.orderBy(url, types)}${
        limit ? ` limit ${Number(limit)}` : ""
      }${offset ? ` offset ${Number(offset)}` : ""}`;
      const { rows } = await this.db.query<{ row: Row }>(text, sql.params);
      let count: number | undefined;
      if (prefer.includes("count=")) {
        const countSql = new Sql();
        const countWhere = await this.where(countSql, table, url);
        const result = await this.db.query<{ n: string | number }>(
          `select count(*) as n from public.${ident(table)} t${countWhere}`,
          countSql.params,
        );
        count = Number(result.rows[0].n);
      }
      return { rows: rows.map((r) => r.row), count };
    }

    if (method === "POST") {
      const list = (Array.isArray(body) ? body : [body]) as Row[];
      if (!list.length) return { rows: [] };
      const columnsParam = url.searchParams.get("columns");
      const keys = columnsParam
        ? columnsParam.split(",").map(unquote)
        : Array.from(new Set(list.flatMap((row) => Object.keys(row))));
      for (const key of keys) {
        if (!types.has(key)) throw new PgrstError(400, "PGRST204", `column ${key} of ${table} not found`);
      }
      const cols = keys.map(ident).join(",");
      const sql = new Sql();
      const source = `select ${keys.map((k) => `r.${ident(k)}`).join(",")} from jsonb_populate_recordset(null::public.${ident(table)}, ${sql.bind(JSON.stringify(list))}::text::jsonb) r`;
      let conflict = "";
      const onConflict = url.searchParams.get("on_conflict");
      if (prefer.includes("resolution=ignore-duplicates")) {
        conflict = ` on conflict${onConflict ? ` (${onConflict.split(",").map(ident).join(",")})` : ""} do nothing`;
      } else if (prefer.includes("resolution=merge-duplicates")) {
        const target = onConflict ? onConflict.split(",") : await this.primaryKey(table);
        const updates = keys.filter((k) => !target.includes(k)).map((k) => `${ident(k)} = excluded.${ident(k)}`);
        conflict = ` on conflict (${target.map(ident).join(",")}) do ${updates.length ? `update set ${updates.join(", ")}` : "nothing"}`;
      }
      const { rows } = await this.db.query<{ row: Row }>(
        `with ins as (insert into public.${ident(table)} (${cols}) ${source}${conflict} returning *) select to_jsonb(ins) as row from ins`,
        sql.params,
      );
      return { rows: await this.returning(table, url, prefer, rows.map((r) => r.row)) };
    }

    if (method === "PATCH") {
      const data = body as Row;
      const keys = Object.keys(data);
      for (const key of keys) {
        if (!types.has(key)) throw new PgrstError(400, "PGRST204", `column ${key} of ${table} not found`);
      }
      const sql = new Sql();
      const json = sql.bind(JSON.stringify(data));
      const where = await this.where(sql, table, url);
      const set = keys.map((k) => `${ident(k)} = r.${ident(k)}`).join(", ");
      if (!keys.length) return { rows: [] };
      const { rows } = await this.db.query<{ row: Row }>(
        `with upd as (update public.${ident(table)} t set ${set}
            from jsonb_populate_record(null::public.${ident(table)}, ${json}::text::jsonb) r${where} returning t.*)
         select to_jsonb(upd) as row from upd`,
        sql.params,
      );
      return { rows: await this.returning(table, url, prefer, rows.map((r) => r.row)) };
    }

    if (method === "DELETE") {
      const sql = new Sql();
      const where = await this.where(sql, table, url);
      if (!where) throw new PgrstError(400, "21000", "DELETE requires a WHERE clause");
      const { rows } = await this.db.query<{ row: Row }>(
        `with del as (delete from public.${ident(table)} t${where} returning t.*) select to_jsonb(del) as row from del`,
        sql.params,
      );
      return { rows: await this.returning(table, url, prefer, rows.map((r) => r.row)) };
    }
    throw new PgrstError(405, "PGRST117", `method ${method}`);
  }

  private async primaryKey(table: string): Promise<string[]> {
    const { rows } = await this.db.query<{ attname: string }>(
      `select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = $1::regclass and i.indisprimary`,
      [`public.${table}`],
    );
    return rows.map((r) => r.attname);
  }

  private async handleRpc(name: string, args: Row): Promise<unknown> {
    const { rows: found } = await this.db.query<{ args: string[] | null; types: string[]; retset: boolean; typtype: string; rettype: string }>(
      `select p.proargnames as args,
              (select coalesce(array_agg(format_type(t, null) order by o), '{}') from unnest(p.proargtypes::oid[]) with ordinality u(t, o)) as types,
              p.proretset as retset, y.typtype as typtype, format_type(p.prorettype, null) as rettype
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_type y on y.oid = p.prorettype
        where n.nspname = 'public' and p.proname = $1`,
      [name],
    );
    const fn = found[0];
    if (!fn) throw new PgrstError(404, "PGRST202", `function not found: ${name}`);
    const sql = new Sql();
    const named = Object.entries(args).map(([key, value]) => {
      const at = (fn.args ?? []).indexOf(key);
      if (at < 0 || at >= fn.types.length) throw new PgrstError(404, "PGRST202", `no argument ${key} on ${name}`);
      const type = fn.types[at];
      const text = value === null || value === undefined ? null : typeof value === "object" ? JSON.stringify(value) : String(value);
      return `${ident(key)} => (${sql.bind(text)}::text)::${type}`;
    });
    const call = `public.${ident(name)}(${named.join(", ")})`;
    const composite = fn.typtype === "c" || fn.rettype === "record";
    if (fn.retset || composite) {
      const { rows } = await this.db.query<{ row: Row }>(`select to_jsonb(r) as row from ${call} r`, sql.params);
      const out = rows.map((r) => r.row);
      return fn.retset ? out : (out[0] ?? null);
    }
    if (fn.rettype === "void") {
      await this.db.query(`select ${call}`, sql.params);
      return null;
    }
    const { rows } = await this.db.query<{ v: unknown }>(`select to_jsonb(${call}) as v`, sql.params);
    return rows[0]?.v ?? null;
  }

  // ---- Storage (파일로 보관) ------------------------------------------------

  private storagePath(rest: string): string {
    const clean = decodeURIComponent(rest).split("/").filter((part) => part && part !== "..");
    return path.join(this.storageDir, ...clean);
  }

  private handleStorage(method: string, rest: string, headers: http.IncomingHttpHeaders, body: Buffer, res: http.ServerResponse): boolean {
    if (rest.startsWith("list/") && method === "POST") {
      const options = JSON.parse(body.toString("utf8") || "{}") as { prefix?: string };
      const dir = this.storagePath(`${rest.slice(5)}/${options.prefix ?? ""}`);
      const items = fs.existsSync(dir)
        ? fs.readdirSync(dir, { withFileTypes: true }).map((entry) => ({
            name: entry.name,
            id: entry.isDirectory() ? null : entry.name,
            metadata: entry.isDirectory() ? null : { size: fs.statSync(path.join(dir, entry.name)).size },
          }))
        : [];
      send(res, 200, items);
      return true;
    }
    const file = this.storagePath(rest);
    if (method === "POST" || method === "PUT") {
      if (fs.existsSync(file) && String(headers["x-upsert"]) !== "true") {
        send(res, 400, { statusCode: "409", error: "Duplicate", message: "The resource already exists" });
        return true;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, unwrapMultipart(body, headers["content-type"]));
      send(res, 200, { Key: rest, Id: rest });
      return true;
    }
    if (method === "GET" || method === "HEAD") {
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        send(res, 400, { statusCode: "404", error: "not_found", message: "Object not found" });
        return true;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(method === "HEAD" ? undefined : fs.readFileSync(file));
      return true;
    }
    return false;
  }

  // ---- 서버 ---------------------------------------------------------------

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse, url: URL, raw: Buffer): Promise<void> {
    const method = req.method ?? "GET";
    const pathname = url.pathname;
    this.requests.push(`${method} ${pathname}`);
    if (this.extra && (await this.extra(req, res, url, raw))) return;

    if (pathname.startsWith("/anthropic/")) {
      const body = JSON.parse(raw.toString("utf8") || "{}") as Row;
      if (!this.anthropic) {
        send(res, 500, { type: "error", error: { type: "api_error", message: "no fake anthropic" } });
        return;
      }
      const message = await this.anthropic(body);
      if (body.stream) writeSse(res, message);
      else send(res, 200, message);
      return;
    }
    if (pathname.startsWith("/storage/v1/object/")) {
      if (this.handleStorage(method, pathname.slice("/storage/v1/object/".length), req.headers, raw, res)) return;
    }
    if (pathname.startsWith("/rest/v1/rpc/")) {
      let out = await this.handleRpc(pathname.slice("/rest/v1/rpc/".length), JSON.parse(raw.toString("utf8") || "{}") as Row);
      if (Array.isArray(out) && url.searchParams.get("select")) {
        const selection = parseSelect(url.searchParams.get("select"));
        out = (out as Row[]).map((row) => {
          if (selection.star) return row;
          return Object.fromEntries(selection.columns.map(({ alias, column }) => [alias, row[column]]));
        });
      }
      if (String(req.headers.accept ?? "").includes("application/vnd.pgrst.object+json") && Array.isArray(out)) {
        if (out.length !== 1) {
          send(res, 406, { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${out.length} rows`, hint: null });
          return;
        }
        send(res, 200, out[0]);
        return;
      }
      send(res, 200, out);
      return;
    }
    if (pathname.startsWith("/rest/v1/")) {
      const table = pathname.slice("/rest/v1/".length);
      const prefer = String(req.headers.prefer ?? "");
      const body = raw.length ? (JSON.parse(raw.toString("utf8")) as unknown) : undefined;
      const { rows, count } = await this.handleTable(method, table, url, prefer, body);
      const headers: Record<string, string> = {};
      if (count !== undefined) headers["content-range"] = `*/${count}`;
      if (rows === null) {
        res.writeHead(204, headers);
        res.end();
        return;
      }
      if (String(req.headers.accept ?? "").includes("application/vnd.pgrst.object+json")) {
        if (rows.length !== 1) {
          send(res, 406, { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${rows.length} rows`, hint: null });
          return;
        }
        send(res, 200, rows[0], headers);
        return;
      }
      if (method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      send(res, method === "POST" ? 201 : 200, rows, headers);
      return;
    }
    send(res, 404, { message: `no route ${pathname}` });
  }

  async listen(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://localhost");
        this.dispatch(req, res, url, Buffer.concat(chunks)).catch((error: unknown) => {
          const e = error as { status?: number; code?: string; message?: string; detail?: string };
          const status = e.status ?? SQLSTATE_STATUS[String(e.code)] ?? 500;
          if (!res.headersSent) {
            send(res, status, { code: e.code ?? "XX000", message: e.message ?? String(error), details: e.detail ?? null, hint: null });
          } else {
            res.end();
          }
        });
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as { port: number };
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
    fs.rmSync(this.storageDir, { recursive: true, force: true });
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}

/** supabase-js 는 Blob 을 multipart 로 보낸다. 파일 부분만 꺼낸다. */
function unwrapMultipart(body: Buffer, contentType: string | undefined): Buffer {
  const match = /multipart\/form-data;\s*boundary=(.+)$/.exec(contentType ?? "");
  if (!match) return body;
  const boundary = Buffer.from(`--${match[1].replace(/^"|"$/g, "")}`);
  let at = body.indexOf(boundary);
  while (at >= 0) {
    const next = body.indexOf(boundary, at + boundary.length);
    if (next < 0) break;
    const part = body.subarray(at + boundary.length, next);
    const split = part.indexOf("\r\n\r\n");
    if (split >= 0 && /filename=|name=""/.test(part.subarray(0, split).toString("utf8"))) {
      return part.subarray(split + 4, part.length - 2);
    }
    at = next;
  }
  return body;
}

/** Anthropic 스트림 형식. 답 하나를 이벤트로 풀어 보낸다. */
function writeSse(res: http.ServerResponse, message: Row): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type: string, data: Row) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = (message.usage ?? {}) as Row;
  event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } });
  (message.content as Row[]).forEach((block, index) => {
    if (block.type === "text") {
      event("content_block_start", { index, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
    } else {
      event("content_block_start", { index, content_block: block });
    }
    event("content_block_stop", { index });
  });
  event("message_delta", { delta: { stop_reason: message.stop_reason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens ?? 0 } });
  event("message_stop", {});
  res.end();
}
