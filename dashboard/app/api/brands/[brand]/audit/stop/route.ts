import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import { isValidSlug } from "@/lib/paths";
import {
  inspectAuditProcess,
  readAuditJob,
  resolveAuditRuntimePaths,
  withAuditJobLock,
  writeAuditJob,
  terminalAuditStatus,
} from "@/lib/runs/audit-jobs";
import { authorizeBrand } from "@/lib/route-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "audit:run");
  if (!authorization.ok) return authorization.response;
  const paths = await resolveAuditRuntimePaths(params.brand);
  if (!paths) return new NextResponse("brand runtime not found", { status: 404 });

  try {
    return await withAuditJobLock(paths.jobPath, async () => {
      const job = await readAuditJob(paths.jobPath, params.brand);
      if (!job) return new NextResponse("no job", { status: 404 });

      // 03은 호출별 JSONL을 flush하므로 SIGTERM 이후에도 동일 run을 재개할 수 있다.
      const processState = await inspectAuditProcess(job);
      if (processState === "unknown") {
        return NextResponse.json(
          { error: "audit 프로세스 소유권을 확인할 수 없어 종료 신호를 보내지 않았습니다." },
          { status: 503 },
        );
      }
      let signalSent = false;
      if (processState === "alive") {
        try {
          process.kill(job.pid, "SIGTERM");
          signalSent = true;
        } catch {
          // 검증 직후 종료됐으면 terminal marker를 아래에서 다시 확인한다.
        }
      }
      if (signalSent) {
        job.status = "stopped";
      } else {
        let log = "";
        try {
          log = await fs.readFile(paths.logPath, "utf8");
        } catch {
          /* marker가 없으면 stopped fallback */
        }
        job.status = terminalAuditStatus(log);
      }
      await writeAuditJob(paths.jobPath, job);
      return NextResponse.json({ ok: true });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("file lock timeout:")) {
      return NextResponse.json({ error: "audit job 제어가 잠겨 있습니다." }, { status: 503 });
    }
    throw error;
  }
}
