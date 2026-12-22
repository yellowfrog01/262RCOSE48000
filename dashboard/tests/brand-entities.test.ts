import assert from "node:assert/strict";
import test from "node:test";
import {
  isPlausibleUnregisteredBrandName,
  sanitizeBrandRanking,
} from "../lib/brands/entities";
import { runBrands } from "../lib/prompts/sources";
import type { PromptRunRow } from "../lib/report/data";
import type { NeutralBrandRanking, NeutralBrandRow } from "../types";

test("brand entity guard rejects descriptors and preserves plausible unregistered brands", () => {
  for (const generic of [
    "프레임",
    "맞춤 안경",
    "있습니다.",
    "3D 얼굴 스캔",
    "Low Bridge Fit",
    "Adjustable Nose Pads",
    "안경렌즈",
    "맞춤렌즈",
    "개인 맞춤형 렌즈",
    "안경점 방문",
    "난시 축",
    "블루라이트 차단",
    "다리 벌어짐",
    "한국에서 접근성",
    "도수 정확성",
    "스타일 살리기",
    "양안 PD",
    "작고 안정적인 프레임",
    "재조정 가능성",
    "구체적인 비교",
    "한 줄 팁",
  ]) {
    assert.equal(isPlausibleUnregisteredBrandName(generic), false, generic);
  }
  for (const actual of [
    "Warby Parker",
    "HOYA",
    "iAyez",
    "아이닥안경",
    "호야렌즈",
    "니콘렌즈",
    "자이스렌즈",
    "One Of One Eyewear",
  ]) {
    assert.equal(isPlausibleUnregisteredBrandName(actual), true, actual);
  }
});

test("ranking sanitizer keeps registered entities, removes generic rows, and recomputes rank", () => {
  const rows: NeutralBrandRow[] = [
    { rank: 1, brand: "프레임", hit_count: 22, share: 73.3, aliases: ["프레임"], is_ours: false, is_known_competitor: false },
    { rank: 2, brand: "맞춤 안경", hit_count: 13, share: 43.3, aliases: ["맞춤 안경"], is_ours: false, is_known_competitor: false },
    { rank: 3, brand: "브리즘", hit_count: 7, share: 23.3, aliases: ["브리즘"], is_ours: true, is_known_competitor: false },
    { rank: 4, brand: "Warby Parker", hit_count: 5, share: 16.7, aliases: ["Warby Parker"], is_ours: false, is_known_competitor: false },
    { rank: 5, brand: "안경", hit_count: 4, share: 13.3, aliases: ["안경"], is_ours: false, is_known_competitor: true },
    { rank: 6, brand: "아이닥안경", hit_count: 2, share: 6.7, aliases: ["아이닥안경"], is_ours: false, is_known_competitor: false },
  ];
  const ranking: NeutralBrandRanking = {
    brand_name: "브리즘",
    total_runs: 30,
    distinct_prompts: 15,
    our_brand_rank: 3,
    our_brand_share: 23.3,
    our_brand_hit_count: 7,
    total_brands_detected: rows.length,
    rows,
  };

  const clean = sanitizeBrandRanking(ranking);
  assert.deepEqual(clean?.rows.map((row) => row.brand), ["브리즘", "Warby Parker", "안경", "아이닥안경"]);
  assert.equal(clean?.our_brand_rank, 1);
  assert.equal(clean?.total_brands_detected, 4);
  assert.equal(clean?.rows.find((row) => row.brand === "안경")?.is_known_competitor, true);
});

test("per-response tracking applies the same entity guard to parsed brand lists", () => {
  const rankingRows: NeutralBrandRow[] = [
    { rank: 1, brand: "브리즘", hit_count: 1, share: 50, aliases: ["브리즘"], is_ours: true, is_known_competitor: false },
    { rank: 2, brand: "Warby Parker", hit_count: 1, share: 50, aliases: ["Warby Parker"], is_ours: false, is_known_competitor: false },
  ];
  const run = {
    key: "openai::1",
    engine: "openai",
    run_number: 1,
    raw: { response: "브리즘, Warby Parker와 아이닥안경을 살펴봤습니다." },
    parsed: {
      all_mentioned_brands: "브리즘; Warby Parker; 아이닥안경; 프레임; 있습니다.; 3D 얼굴 스캔",
      brands_in_response: "프레임; 아이닥안경",
    },
  } as unknown as PromptRunRow;

  assert.deepEqual(runBrands(run, rankingRows), [
    { name: "브리즘", kind: "ours" },
    { name: "아이닥안경", kind: "other" },
    { name: "Warby Parker", kind: "other" },
  ]);
});
