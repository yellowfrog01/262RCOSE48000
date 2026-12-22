import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { brandsRoots, isValidSlug } from "@/lib/paths";
import { runProcess } from "@/lib/process";
import { authorizeBrand } from "@/lib/route-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ESTIMATE_TIMEOUT_MS = 30_000;
const MAX_ESTIMATE_CALLS = 10_000;

interface BrandRuntimePaths {
  repoRoot: string;
  brandConfig: string;
}

async function runtimePaths(slug: string): Promise<BrandRuntimePaths | null> {
  for (const root of brandsRoots()) {
    const brandConfig = path.join(root, slug, "brand_config.json");
    try {
      const stat = await fs.stat(brandConfig);
      if (stat.isFile()) return { repoRoot: path.dirname(root), brandConfig };
    } catch {
      // try next
    }
  }
  return null;
}

function parseCallCount(raw: string | null): number | null {
  if (raw === null || raw === "") return 0;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_ESTIMATE_CALLS) return null;
  return parsed;
}

// pipeline/cost_utils.py의 JSON CLI를 호출해 한 사이클/N건 비용을 추정한다.
export async function GET(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "audit:run");
  if (!authorization.ok) return authorization.response;
  const paths = await runtimePaths(params.brand);
  if (!paths) return new NextResponse("brand not found", { status: 404 });

  const nCalls = parseCallCount(req.nextUrl.searchParams.get("n_calls"));
  if (nCalls === null) {
    return new NextResponse(`n_calls must be an integer between 0 and ${MAX_ESTIMATE_CALLS}`, {
      status: 400,
    });
  }

  const args = [
    path.join(paths.repoRoot, "pipeline", "cost_utils.py"),
    "--brand",
    paths.brandConfig,
    "--json",
  ];
  if (nCalls > 0) args.push("--n-calls", String(nCalls));
  const result = await runProcess("python3", args, {
    cwd: paths.repoRoot,
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
    timeoutMs: ESTIMATE_TIMEOUT_MS,
    maxOutputBytes: 1_000_000,
  });

  if (result.timedOut) {
    return NextResponse.json({ error: "estimator timed out" }, { status: 504 });
  }
  if (result.outputLimitExceeded) {
    return NextResponse.json({ error: "estimator output too large" }, { status: 500 });
  }
  if (result.code !== 0) {
    return NextResponse.json(
      { error: "estimator failed", code: result.code, stderr: result.stderr.slice(0, 500) },
      { status: 500 },
    );
  }
  try {
    return NextResponse.json(JSON.parse(result.stdout));
  } catch {
    return NextResponse.json(
      { error: "invalid output", raw: result.stdout.slice(0, 500) },
      { status: 500 },
    );
  }
}
