import assert from "node:assert/strict";
import test from "node:test";
import {
  BrandValueAxisSchema,
  UNIVERSAL_AXES,
  UNIVERSAL_AXIS_IDS,
  ValueAxesSettingSchema,
  resolveValueAxes,
  valueAxisLabel,
} from "../lib/value-axes/contracts";

test("universal axes are the fixed five with stable ids", () => {
  assert.deepEqual(UNIVERSAL_AXIS_IDS, [
    "effect",
    "value",
    "safety",
    "usability",
    "trust",
  ]);
  assert.equal(UNIVERSAL_AXES.length, 5);
});

test("brand axis id cannot collide with universal ids or break slug rules", () => {
  assert.equal(
    BrandValueAxisSchema.safeParse({ id: "safety", label: "안전" }).success,
    false,
  );
  assert.equal(
    BrandValueAxisSchema.safeParse({ id: "Rental-Cost", label: "렌탈" }).success,
    false,
  );
  const ok = BrandValueAxisSchema.parse({
    id: "rental_cost",
    label: "렌탈 비용 구조",
    evidence: "팩트북: 월 2-4만원대 렌탈",
  });
  assert.equal(ok.weight, 2);
  assert.deepEqual(ok.keywords, []);
});

test("setting schema rejects duplicate brand axes and unknown weight keys", () => {
  assert.equal(
    ValueAxesSettingSchema.safeParse({
      brand_axes: [
        { id: "a_one", label: "하나" },
        { id: "a_one", label: "둘" },
      ],
      universal_weights: {},
    }).success,
    false,
  );
  assert.equal(
    ValueAxesSettingSchema.safeParse({
      brand_axes: [],
      universal_weights: { unknown_axis: 3 },
    }).success,
    false,
  );
});

test("parseValueAxesSetting drops invalid keywords instead of demoting the whole setting", async () => {
  const { parseValueAxesSetting } = await import("../lib/value-axes");
  // 파이프라인(_clean_keywords)과 동일: 1자 키워드·중복은 버리고 축은 살린다.
  const setting = parseValueAxesSetting({
    brand_axes: [
      {
        id: "direct_channel",
        label: "다이렉트 가입",
        keywords: ["다이렉트", "앱", "다이렉트", " 비대면 "],
      },
    ],
    universal_weights: {},
  });
  assert.equal(setting.brand_axes.length, 1);
  assert.deepEqual(setting.brand_axes[0].keywords, ["다이렉트", "비대면"]);
  // 키워드가 아닌 위반(축 id 충돌 등)은 여전히 전체 강등.
  const demoted = parseValueAxesSetting({
    brand_axes: [{ id: "safety", label: "충돌" }],
    universal_weights: {},
  });
  assert.deepEqual(demoted.brand_axes, []);
});

test("resolveValueAxes merges universal pool with confirmed brand axes", () => {
  const setting = ValueAxesSettingSchema.parse({
    brand_axes: [{ id: "ems_tech", label: "EMS 기술", weight: 3 }],
    universal_weights: { value: 3 },
  });
  const axes = resolveValueAxes(setting);
  assert.equal(axes.length, 6);
  assert.equal(axes.find((axis) => axis.id === "value")?.weight, 3);
  assert.equal(axes.find((axis) => axis.id === "effect")?.weight, 2);
  assert.equal(axes.at(-1)?.kind, "brand");
  assert.equal(valueAxisLabel(axes, "ems_tech"), "EMS 기술");
  // 정의에 없는 태그(구버전 산출물)는 id 그대로 노출
  assert.equal(valueAxisLabel(axes, "legacy_axis"), "legacy_axis");
});
