import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { brandsRoots, isValidSlug } from "@/lib/paths";
import { authorizeBrand } from "@/lib/route-access";
import { atomicWriteJson, withFileLock } from "@/lib/atomic-file";

export const dynamic = "force-dynamic";

export interface ReviewFlag {
  prompt_id: string;
  run_number: number;
  flagged: boolean;
  note: string;
  updated_at: string;
}

async function flagsPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "results");
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        return path.join(candidate, "review_flags.json");
      }
    } catch {
      // try next
    }
  }
  return null;
}

async function loadFlags(p: string, strict = false): Promise<ReviewFlag[]> {
  try {
    const text = await fs.readFile(p, "utf8");
    const data = JSON.parse(text);
    if (!Array.isArray(data?.flags)) {
      if (strict) throw new Error("review_flags.json flags must be an array");
      return [];
    }
    return data.flags;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

export async function GET(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;
  const p = await flagsPath(params.brand);
  if (!p) return NextResponse.json({ flags: [] });
  return NextResponse.json({ flags: await loadFlags(p) });
}

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new NextResponse("invalid json", { status: 400 });
  }
  const b = body as Record<string, unknown>;
  const promptId = String(b?.prompt_id ?? "").trim();
  const runNumberRaw = b?.run_number;
  const runNumber = typeof runNumberRaw === "number" ? runNumberRaw : Number(runNumberRaw);
  if (!promptId || !Number.isFinite(runNumber)) {
    return new NextResponse("missing prompt_id or run_number", { status: 400 });
  }
  const flagged = Boolean(b?.flagged);
  const note = String(b?.note ?? "").slice(0, 2000);

  const p = await flagsPath(params.brand);
  if (!p) return new NextResponse("brand not found", { status: 404 });

  const total = await withFileLock(p, async () => {
    const flags = await loadFlags(p, true);
    const idx = flags.findIndex(
      (f) => f.prompt_id === promptId && f.run_number === runNumber,
    );
    const updated: ReviewFlag = {
      prompt_id: promptId,
      run_number: runNumber,
      flagged,
      note,
      updated_at: new Date().toISOString(),
    };
    if (idx >= 0) {
      if (!flagged && !note) {
        flags.splice(idx, 1); // 깔끔히 정리 — flagged=false + note 없으면 삭제
      } else {
        flags[idx] = updated;
      }
    } else if (flagged || note) {
      flags.push(updated);
    }
    await atomicWriteJson(p, { flags });
    return flags.length;
  });
  return NextResponse.json({ ok: true, total });
}
