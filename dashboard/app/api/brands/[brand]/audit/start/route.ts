import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { isValidSlug } from "@/lib/paths";
import { supabaseEnabled } from "@/lib/supabase";
import { exportCompetitorsToConfig } from "@/lib/brands/competitors";
import { exportPromptsToConfig } from "@/lib/prompts";
import {
  inspectAuditProcess,
  readAuditJob,
  resolveAuditRuntimePaths,
  withAuditJobLock,
  writeAuditJob,
  type AuditJob,
} from "@/lib/runs/audit-jobs";
import { authorizeBrand } from "@/lib/route-access";
import { resolveExistingRunDirectory } from "@/lib/run-id";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 03 audit을 백그라운드 subprocess로 실행. job 상태는 results/.audit_job.json에 저장.
// status / stop 엔드포인트가 같은 파일 읽고 PID로 제어.

const MAX_AUDIT_CALLS = (() => {
  const value = Number(process.env.AUDIT_MAX_CALLS ?? 500);
  return Number.isSafeInteger(value) && value > 0 ? value : 500;
})();

async function resumableRunId(resultsDir: string): Promise<string | null> {
  try {
    const runId = (await fs.readFile(path.join(resultsDir, "latest_run.txt"), "utf8")).trim();
    const runDirectory = await resolveExistingRunDirectory(path.join(resultsDir, "runs"), runId);
    if (!runDirectory) return null;
    const manifest = JSON.parse(
      await fs.readFile(path.join(runDirectory, "manifest.json"), "utf8"),
    ) as { status?: string };
    return ["running", "partial", "unusable"].includes(String(manifest.status)) ? runId : null;
  } catch {
    return null;
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "audit:run");
  if (!authorization.ok) return authorization.response;
  let body: { max_calls?: number } = {};
  try {
    body = await req.json();
  } catch {
    /* allow empty body */
  }
  const maxCalls = Number(body?.max_calls ?? 0);
  if (!Number.isSafeInteger(maxCalls) || maxCalls <= 0 || maxCalls > MAX_AUDIT_CALLS) {
    return new NextResponse(`max_calls required (1-${MAX_AUDIT_CALLS})`, { status: 400 });
  }

  const paths = await resolveAuditRuntimePaths(params.brand);
  if (!paths) return new NextResponse("brand runtime not found", { status: 404 });
  const { repoRoot: root, jobPath: jobP, resultsDir, logPath } = paths;

  try {
    return await withAuditJobLock(jobP, async () => {
    // 기존 실행 중 job이 있으면 거부
    const existing = await readAuditJob(jobP, params.brand);
    const existingState = existing ? await inspectAuditProcess(existing) : "dead";
    if (existing && existingState !== "dead") {
      return NextResponse.json(
        {
          error: existingState === "unknown"
            ? "이전 audit 프로세스 소유권을 확인할 수 없어 새 실행을 차단했습니다."
            : "이전 audit 프로세스가 아직 종료되지 않았습니다.",
          job: existing,
        },
        { status: 409 },
      );
    }

    // DB가 정본이면 실행 캐시 export도 paid-step preflight의 일부다. 실패나 0행을
    // 무시하면 이전 prompts.csv로 비용을 쓰게 되므로 fail-closed 처리한다.
    if (supabaseEnabled()) {
      try {
        const competitorResult = await exportCompetitorsToConfig(params.brand);
        const promptCount = await exportPromptsToConfig(params.brand);
        if (promptCount <= 0) {
          return NextResponse.json(
            { error: "활성 프롬프트가 0개라 감사를 시작하지 않았습니다." },
            { status: 409 },
          );
        }
        console.log(
          `[audit/start] 실행 캐시 export 완료: ${params.brand} ` +
            `prompts=${promptCount}, competitors=${competitorResult.competitors}`,
        );
      } catch (error) {
        console.error("[audit/start] 실행 캐시 export 실패:", error);
        return NextResponse.json(
          { error: "최신 감사 설정을 내보내지 못해 실행을 중단했습니다." },
          { status: 503 },
        );
      }
    }

    await fs.writeFile(logPath, "", "utf8");

    const brandConfig = path.relative(root, paths.brandConfig).split(path.sep).join("/");
    const runId = await resumableRunId(resultsDir);
    const childArgs = [
      "pipeline/03_run_audit.py",
      "--brand",
      brandConfig,
      "--max-calls",
      String(maxCalls),
    ];
    if (runId) childArgs.push("--resume", runId);
    // stdout/stderr가 같은 WriteStream을 각각 종료시키는 경쟁을 피하기 위해
    // 하나의 상속 FD에 직접 연결한다. spawn 이벤트까지 기다리면 ENOENT 같은
    // 시작 실패가 미처리 error 이벤트로 프로세스를 종료시키지 않는다.
    const logHandle = await fs.open(logPath, "a");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("python3", childArgs, {
        cwd: root,
        env: { ...process.env, PYTHONUNBUFFERED: "1" },
        detached: true,
        stdio: ["ignore", logHandle.fd, logHandle.fd],
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
    } catch (error) {
      console.error("[audit/start] subprocess 시작 실패:", error);
      return new NextResponse("failed to spawn", { status: 500 });
    } finally {
      await logHandle.close().catch(() => undefined);
    }
    if (!child.pid) return new NextResponse("failed to spawn", { status: 500 });
    child.unref();

    const job: AuditJob = {
      pid: child.pid,
      brand: params.brand,
      run_id: runId ?? undefined,
      max_calls: maxCalls,
      started_at: new Date().toISOString(),
      log_path: logPath,
      status: "running",
    };
    try {
      await writeAuditJob(jobP, job);
    } catch (error) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // 이미 종료된 child는 정리할 필요가 없다.
      }
      throw error;
    }

    // 온보딩 중 브랜드면 auditing 으로 전이 — best-effort, audit 실행에는 무영향.
    try {
      const { getOnboardingState, transitionOnboarding } = await import("@/lib/onboarding");
      const onboarding = await getOnboardingState(params.brand);
      if (onboarding && onboarding.status === "audit_ready") {
        await transitionOnboarding(params.brand, ["audit_ready"], "auditing", onboarding.version);
      }
    } catch {
      // 온보딩 상태 갱신 실패는 audit 을 막지 않는다.
    }

      return NextResponse.json({ ok: true, resumed: Boolean(runId), job });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("file lock timeout:")) {
      return NextResponse.json(
        { error: "audit job 잠금을 확인해야 합니다. 중복 실행 방지를 위해 시작하지 않았습니다." },
        { status: 409 },
      );
    }
    throw error;
  }
}
