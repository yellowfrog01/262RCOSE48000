import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { brandsRoots } from "../lib/paths";

test("CLINIC_DATA_DIR 가 브랜드 루트를 바꾼다 (GEO_BRANDS_DIR 이 우선)", () => {
  const prevG = process.env.GEO_BRANDS_DIR;
  const prevC = process.env.CLINIC_DATA_DIR;
  try {
    delete process.env.GEO_BRANDS_DIR;
    process.env.CLINIC_DATA_DIR = "/tmp/clinic-z";
    assert.deepEqual(brandsRoots(), [path.resolve("/tmp/clinic-z")]);
    process.env.GEO_BRANDS_DIR = "/tmp/geo-a";
    assert.deepEqual(brandsRoots(), [path.resolve("/tmp/geo-a")]);
    delete process.env.GEO_BRANDS_DIR;
    delete process.env.CLINIC_DATA_DIR;
    assert.ok(brandsRoots().every((r) => r.endsWith("brands")));
  } finally {
    if (prevG === undefined) delete process.env.GEO_BRANDS_DIR; else process.env.GEO_BRANDS_DIR = prevG;
    if (prevC === undefined) delete process.env.CLINIC_DATA_DIR; else process.env.CLINIC_DATA_DIR = prevC;
  }
});
