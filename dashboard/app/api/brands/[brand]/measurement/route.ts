import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { brandsRoots, isValidSlug } from "@/lib/paths";
import { supabaseEnabled, getServiceClient } from "@/lib/supabase";
import { authorizeBrand } from "@/lib/route-access";
import { atomicWriteJson, withFileLock } from "@/lib/atomic-file";

export const dynamic = "force-dynamic";

async function pausedPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "results");
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return path.join(candidate, "measurement_paused.json");
    } catch {
      // try next
    }
  }
  return null;
}

async function load(p: string, strict = false): Promise<string[]> {
  try {
    const data = JSON.parse(await fs.readFile(p, "utf8"));
    if (!Array.isArray(data?.paused)) {
      if (strict) throw new Error("measurement_paused.json paused must be an array");
      return [];
    }
    return data.paused.filter((x: unknown) => typeof x === "string");
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

export async function GET(_req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;
  const p = await pausedPath(params.brand);
  if (!p) return NextResponse.json({ paused: [] });
  return NextResponse.json({ paused: await load(p) });
}

export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "measurement:write");
  if (!authorization.ok) return authorization.response;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new NextResponse("invalid json", { status: 400 });
  }
  const b = body as Record<string, unknown>;
  const ids: string[] = Array.isArray(b?.prompt_ids)
    ? (b.prompt_ids as unknown[]).map((x) => String(x).trim()).filter(Boolean)
    : b?.prompt_id
      ? [String(b.prompt_id).trim()]
      : [];
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0 || uniqueIds.length > 1_000 || uniqueIds.some((id) => id.length > 200)) {
    return new NextResponse("invalid prompt_id(s)", { status: 400 });
  }
  if (typeof b?.paused !== "boolean") {
    return new NextResponse("paused must be boolean", { status: 400 });
  }
  const paused = b.paused;

  if (supabaseEnabled()) {
    try {
      const { error } = await getServiceClient()
        .from("prompts")
        .update({ active: !paused })
        .eq("brand_slug", params.brand)
        .in("prompt_id", uniqueIds);
      if (error) throw error;
      const { data, error: readError } = await getServiceClient()
        .from("prompts")
        .select("prompt_id")
        .eq("brand_slug", params.brand)
        .eq("active", false);
      if (readError) throw readError;
      return NextResponse.json({
        ok: true,
        paused: (data ?? []).map((row) => String(row.prompt_id)),
      });
    } catch (e) {
      console.error("[measurement-api] Supabase 업데이트 실패:", e);
      return new NextResponse("measurement update failed", { status: 502 });
    }
  }

  const p = await pausedPath(params.brand);
  if (!p) return new NextResponse("brand not found", { status: 404 });

  const arr = await withFileLock(p, async () => {
    const set = new Set(await load(p, true));
    for (const id of uniqueIds) {
      if (paused) set.add(id);
      else set.delete(id);
    }
    const next = Array.from(set);
    await atomicWriteJson(p, { paused: next });
    return next;
  });
  return NextResponse.json({ ok: true, paused: arr });
}
