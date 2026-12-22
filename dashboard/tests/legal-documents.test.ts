import assert from "node:assert/strict";
import test from "node:test";
import { COMPANY, PRIVACY, TERMS, companyInfoMissing } from "../lib/legal/documents";

test("legal documents carry a version and the sections the law and this service need", () => {
  const privacy = JSON.stringify(PRIVACY);
  for (const needed of ["처리하는 개인정보", "보유 기간", "국외 이전", "Anthropic", "OpenAI", "Google", "정보주체의 권리", "안전성", "개인정보 보호책임자", "쿠키"]) {
    assert.ok(privacy.includes(needed), `처리방침: ${needed}`);
  }
  const terms = JSON.stringify(TERMS);
  for (const needed of ["의료광고", "추정치", "해지", "분쟁"]) assert.ok(terms.includes(needed), `약관: ${needed}`);
  assert.match(TERMS.version, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(PRIVACY.version, /^\d{4}-\d{2}-\d{2}$/);
});

test("company info placeholders are reported (fill before public launch)", () => {
  const missing = companyInfoMissing();
  if (missing.length) console.warn(`[legal] 사업자 정보 미입력: ${missing.join(", ")} — lib/legal/documents.ts COMPANY`);
  assert.deepEqual(missing.filter((key) => !(key in COMPANY)), []);
});
