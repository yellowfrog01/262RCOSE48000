import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCitationSummaryFromTrend } from "../lib/citations/summary";

function world(config: Record<string, unknown>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "citation-fallback-"));
  const results = path.join(root, "results");
  mkdirSync(results, { recursive: true });
  writeFileSync(path.join(root, "brand_config.json"), JSON.stringify(config));
  writeFileSync(path.join(results, "brand_config.json"), JSON.stringify(config));
  writeFileSync(
    path.join(results, "citation_trend.json"),
    JSON.stringify({ total: 30, domains: [{ domain: "blog.naver.com", count: 20 }, { domain: "clinic.example", count: 10 }] }),
  );
  return { results, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("domain-only fallback says a blog-only clinic's own citations cannot be told apart", async () => {
  const { results, done } = world({ brand_name: "튼튼내과", brand_url: "https://blog.naver.com/clinic", owned_url_prefixes: ["blog.naver.com/clinic"] });
  try {
    const summary = await loadCitationSummaryFromTrend(results, []);
    assert.equal(summary?.ownedCitationCount, 0, "도메인만으로는 공유 호스트를 우리 것으로 세지 않는다");
    assert.equal(summary?.ownedUndercounted, true);
  } finally {
    done();
  }
});

test("a clinic on its own domain gets no such note", async () => {
  const { results, done } = world({ brand_name: "튼튼내과", brand_url: "https://clinic.example/", domain: "clinic.example" });
  try {
    const summary = await loadCitationSummaryFromTrend(results, []);
    assert.ok(!summary?.ownedUndercounted);
  } finally {
    done();
  }
});

test("the sources screen shows the note", () => {
  const page = readFileSync(new URL("../components/sources/CitationSources.tsx", import.meta.url), "utf8");
  assert.match(page, /data\.ownedUndercounted/);
});
