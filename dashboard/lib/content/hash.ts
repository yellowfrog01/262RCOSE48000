import { createHash } from "node:crypto";

// 서버 전용 해시 유틸 — 계약 모듈(./execution-contracts)을 순수하게 유지하려고 분리.
export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
