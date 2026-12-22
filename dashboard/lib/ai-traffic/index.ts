import path from "node:path";
import { artifactPrefixRoot, readArtifactText } from "../runs/artifacts";
import { parseDbRunPath } from "../runs";
import { AiTrafficSchema, type AiTraffic } from "./contracts";

export * from "./contracts";

/**
 * results/ai_traffic.json — 없거나 깨져 있으면 null(= 연동 준비 중 카드).
 *
 * GA4 유입은 감사 run과 무관하게 갱신되는 브랜드 단위 데이터라 run 아티팩트에 싣지 않는다.
 * - 파일 백엔드(로컬): dashboardDir 기준 상대 경로(results/ai_traffic.json).
 * - DB 백엔드(배포): dashboardDir 가 __db_runs__ 가상 경로라 상대 경로가 성립하지 않으므로,
 *   브랜드 단위 스토리지 키(brands/<brand>/results/ai_traffic.json)를 직접 읽는다.
 *   업로드는 dashboard/scripts/ai-traffic-upload.ts 가 담당.
 */
export async function loadAiTraffic(dashboardDir: string): Promise<AiTraffic | null> {
  try {
    const db = parseDbRunPath(dashboardDir);
    const filePath = db
      ? path.posix.join(artifactPrefixRoot(), db.brand, "results", "ai_traffic.json")
      : path.join(dashboardDir, "..", "ai_traffic.json");
    const raw = await readArtifactText(filePath);
    if (!raw) return null;
    const parsed = AiTrafficSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      console.error("[ai-traffic] schema mismatch", parsed.error.flatten().fieldErrors);
      return null;
    }
    return parsed.data;
  } catch (error) {
    console.error("[ai-traffic] load failed", error);
    return null;
  }
}
