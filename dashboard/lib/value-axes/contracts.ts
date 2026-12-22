import { z } from "zod";

/**
 * 가치 축(value axis) 계약 — 질문셋·집계·콘텐츠가 공유하는 분류 뼈대.
 *
 * 보편 축 5개는 고정 풀(모든 브랜드 공통, 끌 수 없음)이고, 브랜드 축은
 * 팩트북/KB에서 도출한 후보를 담당자가 확정한 브랜드 자산이다. id 문자열은
 * pipeline/value_axes.py 의 UNIVERSAL_AXES 와 반드시 일치해야 한다.
 *
 * 설계 문서: docs/value_axes_redesign_plan_20260726.md
 */

export interface UniversalAxis {
  id: string;
  label: string;
  kind: "universal";
  description: string;
}

export const UNIVERSAL_AXES: readonly UniversalAxis[] = [
  {
    id: "effect",
    label: "효과/성능",
    kind: "universal",
    description: "약속한 효과가 실제로 나는지, 어느 기간·조건에서 체감되는지",
  },
  {
    id: "value",
    label: "가격/가성비",
    kind: "universal",
    description: "예산·가격대·유지비 대비 살 만한지",
  },
  {
    id: "safety",
    label: "안전성/인증",
    kind: "universal",
    description: "몸·생활에 안전한지, 믿을 만한 인증·검증을 받았는지",
  },
  {
    id: "usability",
    label: "사용 편의",
    kind: "universal",
    description: "쓰기 쉽고 생활 속에서 꾸준히 쓸 수 있는지",
  },
  {
    id: "trust",
    label: "신뢰/평판",
    kind: "universal",
    description: "실패·후회를 피할 수 있는 평판·사용자 반응인지",
  },
] as const;

export const UNIVERSAL_AXIS_IDS = UNIVERSAL_AXES.map((axis) => axis.id);

export const MAX_BRAND_AXES = 5;

const axisId = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{1,31}$/, "axis id must be a lowercase slug");

const axisWeight = z.number().int().min(1).max(3);

/** 담당자가 확정한 브랜드 축 하나. evidence 는 "왜 이 축인가"의 출처 문장. */
export const BrandValueAxisSchema = z
  .object({
    id: axisId.refine((value) => !UNIVERSAL_AXIS_IDS.includes(value), {
      message: "brand axis id collides with a universal axis",
    }),
    label: z.string().trim().min(1).max(40),
    description: z.string().trim().max(500).default(""),
    evidence: z.string().trim().max(500).default(""),
    keywords: z.array(z.string().trim().min(2).max(40)).max(20).default([]),
    weight: axisWeight.default(2),
  })
  .strict();

export const BrandValueAxisListSchema = z
  .array(BrandValueAxisSchema)
  .max(MAX_BRAND_AXES)
  .superRefine((axes, ctx) => {
    const seen = new Set<string>();
    for (const axis of axes) {
      if (seen.has(axis.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate axis id: ${axis.id}`,
        });
        return;
      }
      seen.add(axis.id);
    }
  });

/** 보편 축 사업 중요도 오버라이드 — {axisId: 1~3}. */
export const UniversalAxisWeightsSchema = z
  .record(z.string(), axisWeight)
  .superRefine((weights, ctx) => {
    for (const key of Object.keys(weights)) {
      if (!UNIVERSAL_AXIS_IDS.includes(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `unknown universal axis id: ${key}`,
        });
        return;
      }
    }
  });

export type BrandValueAxis = z.infer<typeof BrandValueAxisSchema>;
export type UniversalAxisWeights = z.infer<typeof UniversalAxisWeightsSchema>;

/** brands.value_axes jsonb 정본 형태. */
export const ValueAxesSettingSchema = z
  .object({
    brand_axes: BrandValueAxisListSchema.default([]),
    universal_weights: UniversalAxisWeightsSchema.default({}),
  })
  .strict();

export type ValueAxesSetting = z.infer<typeof ValueAxesSettingSchema>;

export const EMPTY_VALUE_AXES: ValueAxesSetting = {
  brand_axes: [],
  universal_weights: {},
};

export interface ResolvedValueAxis {
  id: string;
  label: string;
  kind: "universal" | "brand";
  description: string;
  evidence: string;
  weight: number;
}

/** 화면·집계에서 쓰는 최종 축 목록: 보편 5 + 확정 브랜드 축. */
export function resolveValueAxes(setting: ValueAxesSetting): ResolvedValueAxis[] {
  const universal: ResolvedValueAxis[] = UNIVERSAL_AXES.map((axis) => ({
    id: axis.id,
    label: axis.label,
    kind: "universal",
    description: axis.description,
    evidence: "",
    weight: setting.universal_weights[axis.id] ?? 2,
  }));
  const brand: ResolvedValueAxis[] = setting.brand_axes.map((axis) => ({
    id: axis.id,
    label: axis.label,
    kind: "brand",
    description: axis.description,
    evidence: axis.evidence,
    weight: axis.weight,
  }));
  return [...universal, ...brand];
}

/** 축 id → 라벨. 정의에 없는 태그(구버전 산출물)는 id 그대로 노출. */
export function valueAxisLabel(
  axes: ResolvedValueAxis[],
  axisId: string,
): string {
  return axes.find((axis) => axis.id === axisId)?.label ?? axisId;
}
