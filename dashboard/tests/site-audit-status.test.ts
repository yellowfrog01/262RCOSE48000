import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSiteAuditStatus } from "../lib/site-audit";

function withDataDir(files: Record<string, string>, fn: () => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-status-"));
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  const prev = { clinic: process.env.CLINIC_DATA_DIR, geo: process.env.GEO_BRANDS_DIR };
  process.env.CLINIC_DATA_DIR = dir;
  delete process.env.GEO_BRANDS_DIR;
  return fn().finally(() => {
    if (prev.clinic === undefined) delete process.env.CLINIC_DATA_DIR;
    else process.env.CLINIC_DATA_DIR = prev.clinic;
    if (prev.geo !== undefined) process.env.GEO_BRANDS_DIR = prev.geo;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("loadSiteAuditStatus: 상태 파일을 CLINIC_DATA_DIR 에서 읽는다", () =>
  withDataDir(
    {
      "c_ab12cd34/site_audit_status.json": JSON.stringify({
        kind: "tech",
        checked_at: "2026-11-05T03:00:00+00:00",
        state: "needs_check",
        reason: "자바스크립트로 그려지는 사이트",
      }),
    },
    async () => {
      const status = await loadSiteAuditStatus("c_ab12cd34");
      assert.equal(status?.state, "needs_check");
      assert.equal(status?.kind, "tech");
      assert.equal(status?.reason, "자바스크립트로 그려지는 사이트");
    },
  ));

test("loadSiteAuditStatus: 파일 없음·깨짐·모르는 state 는 null(확인 못 함), 0건으로 읽지 않는다", () =>
  withDataDir(
    {
      "c_broken00/site_audit_status.json": "{not json",
      "c_badstat0/site_audit_status.json": JSON.stringify({
        kind: "tech",
        checked_at: "2026-11-05T03:00:00Z",
        state: "all_good",
        reason: "",
      }),
    },
    async () => {
      assert.equal(await loadSiteAuditStatus("c_missing0"), null);
      assert.equal(await loadSiteAuditStatus("c_broken00"), null);
      assert.equal(await loadSiteAuditStatus("c_badstat0"), null);
      assert.equal(await loadSiteAuditStatus("../etc"), null);
    },
  ));
