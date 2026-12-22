import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrandOnlyDetail } from "../components/category/BrandOnlyDetail";
import { CompOnlyDetail } from "../components/category/CompOnlyDetail";
import { H2HDetail } from "../components/category/H2HDetail";
import { CoreCards } from "../components/core/CoreCards";
import { TrendChart } from "../components/core/TrendChart";
import { SourcesExplorer } from "../components/sources/SourcesExplorer";
import { buildBrandSeries, buildCitationSeries } from "../lib/trends/citation";
import { CategoryCardSchema } from "../types";

// The app uses Next's automatic JSX runtime. The standalone tsx test runner
// transpiles imported .tsx files with the classic runtime, so expose React for SSR tests.
(globalThis as typeof globalThis & { React: typeof React }).React = React;
const { createElement } = React;

const EMPTY_SPOTLIGHTS: never[] = [];

const BRAND_ONLY_CARD = CategoryCardSchema.parse({
  category_code: "BRAND_ONLY",
  category: "브랜드 긍정",
  total_rows: 3,
  primary_metric_label: "긍정률",
  primary_metric_value: 66.7,
  primary_metric_count: 2,
  primary_metric_denom: 3,
  secondary_metric_label: "부정률",
  secondary_metric_value: 0,
  extra_metric_value: "33.3",
  explain: "fixture",
});

test("first audit keeps the overview trend slot and explains its single baseline", () => {
  const html = renderToStaticMarkup(
    createElement(TrendChart, {
      brand: "sample",
      history: [],
      currentCards: [BRAND_ONLY_CARD],
      currentAuditEnd: "2026-07-12T00:00:00Z",
      showStats: false,
    }),
  );
  assert.match(html, /회차별 핵심 지표 추이/);
  assert.match(html, /첫 측정값을 기준점/);
  assert.match(html, /첫 회차/);
});

test("core diagnosis grid always retains four category slots", () => {
  const html = renderToStaticMarkup(
    createElement(CoreCards, { brand: "sample", cards: [], compact: true }),
  );
  assert.equal((html.match(/이번 회차 미측정/g) ?? []).length, 4);
});

test("brand-only detail retains recognition and both trend slots without history", () => {
  const html = renderToStaticMarkup(
    createElement(BrandOnlyDetail, {
      brand: "sample",
      card: BRAND_ONLY_CARD,
      recognition: undefined,
      recognitionTrend: [],
      positiveSpotlight: EMPTY_SPOTLIGHTS,
      negativeSpotlight: EMPTY_SPOTLIGHTS,
      trend: [],
    }),
  );
  assert.match(html, /자사 인식 정확도/);
  assert.match(html, /긍정률 추이/);
  assert.match(html, /자사 인식 정확도 추이/);
  assert.match(html, /직전 회차 없음 · 신규/);
});

test("competitor and H2H tabs keep list, ranking, and trend slots when empty", () => {
  const comp = renderToStaticMarkup(
    createElement(CompOnlyDetail, {
      brand: "sample",
      rows: [],
      surfacedSpotlight: EMPTY_SPOTLIGHTS,
      notSurfacedSpotlight: EMPTY_SPOTLIGHTS,
      brandRanking: null,
      compTrends: {},
    }),
  );
  assert.match(comp, /경쟁사별 대안 노출/);
  assert.match(comp, /대안 노출 추이/);
  assert.match(comp, /브랜드 랭킹/);

  const h2h = renderToStaticMarkup(
    createElement(H2HDetail, {
      brand: "sample",
      rows: [],
      winSpotlight: EMPTY_SPOTLIGHTS,
      lossSpotlight: EMPTY_SPOTLIGHTS,
      h2hTrends: {},
    }),
  );
  assert.match(h2h, /경쟁사별 직접 비교/);
  assert.match(h2h, /승\/무\/패 추이/);
  assert.match(h2h, /첫 직접 비교 측정을 기다리고 있습니다/);
});

test("sources explorer retains every major analysis slot with empty inputs", () => {
  const html = renderToStaticMarkup(
    createElement(SourcesExplorer, {
      buckets: [],
      domains: [],
      trend: [],
      brandTrend: [],
      oursBrand: null,
      competitors: [],
      brand: "sample",
      brandName: "Sample",
      patterns: [],
    }),
  );
  for (const label of ["인용 출처", "콘텐츠 유형", "도메인별 인용 추이", "인용 출처 히트맵", "도메인 순위"]) {
    assert.match(html, new RegExp(label));
  }
});

test("first citation audit uses one real point and never synthesizes history", () => {
  const auditEnd = "2026-07-12T00:00:00Z";
  const citation = buildCitationSeries(
    [],
    { totalCitations: 3, topDomains: [{ domain: "evidence.example", count: 3 }] },
    auditEnd,
  );
  const brand = buildBrandSeries(
    [],
    [{ brand: "Sample", count: 2 }],
    auditEnd,
  );
  assert.equal(citation.length, 1);
  assert.equal(brand.length, 1);
  assert.ok(citation.every((point) => !point.timestamp.startsWith("demo-")));
  assert.ok(brand.every((point) => !point.timestamp.startsWith("demo-")));
});
