import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import { isValidSlug } from "@/lib/paths";
import {
  inspectAuditProcess,
  parseAuditProgress,
  readAuditJob,
  resolveAuditRuntimePaths,
  withAuditJobLock,
  writeAuditJob,
  terminalAuditStatus,
} from "@/lib/runs/audit-jobs";
import { authorizeBrand } from "@/lib/route-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "audit:run");
  if (!authorization.ok) return authorization.response;
  const paths = await resolveAuditRuntimePaths(params.brand);
  if (!paths) return NextResponse.json({ job: null });

  try {
    return await withAuditJobLock(paths.jobPath, async () => {
      const job = await readAuditJob(paths.jobPath, params.brand);
      if (!job) return NextResponse.json({ job: null });

      // Check process ownership first. If it is dead, the subsequent log read
      // observes terminal markers flushed during process exit.
      const processState = await inspectAuditProcess(job);
      let log = "";
      try {
        log = await fs.readFile(paths.logPath, "utf8");
      } catch {
        /* 비어있을 수도 */
      }
      const progress = parseAuditProgress(log);
      const alive = processState !== "dead";

      // 종료 상태 자동 갱신
      if (processState === "dead" && job.status === "running") {
        job.status = terminalAuditStatus(log);
        await writeAuditJob(paths.jobPath, job);
      }

      return NextResponse.json({
        job,
        alive,
        process_state: processState,
        progress: { ...progress, max_calls: job.max_calls },
        log_tail: progress.tail,
      });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("file lock timeout:")) {
      return NextResponse.json({ error: "audit job 상태 확인이 잠겨 있습니다." }, { status: 503 });
    }
    throw error;
  }
}
