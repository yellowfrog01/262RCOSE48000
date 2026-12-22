// 가치 축 설정 데이터 액세스.
// 정본은 Supabase brands.value_axes jsonb, env 미설정 시 brand_config.json 폴백.
// brand-settings.ts 와 동일한 구조: 읽기 오버레이 / API 쓰기 / scripts 동기화 공용.
import path from "node:path";
import fs from "node:fs/promises";
import { cache as reactCache } from "react";
import { brandsRoots, isValidSlug } from "../paths";
import { supabaseEnabled, getServiceClient } from "../supabase";
import { artifactFileExists, readArtifactText } from "../runs/artifacts";
import { atomicWriteJson, withFileLock } from "../atomic-file";
import {
  EMPTY_VALUE_AXES,
  ValueAxesSettingSchema,
  type ValueAxesSetting,
} from "./contracts";

function cacheForRequest<CachedFunction extends Function>(fn: CachedFunction): CachedFunction {
  return typeof reactCache === "function" ? reactCache(fn) : fn;
}

function isMissingValueAxesStorage(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  const msg = String(e?.message ?? "").toLowerCase();
  return (
    e?.code === "42P01" ||
    e?.code === "PGRST205" ||
    e?.code === "PGRST204" ||
    (msg.includes("brands") && (msg.includes("does not exist") || msg.includes("schema cache"))) ||
    (msg.includes("value_axes") && msg.includes("column"))
  );
}

// 파이프라인 _clean_keywords 와 동일 규칙: trim 후 2자 미만·중복은 버린다.
// (스키마 상한에 맞춰 40자 초과·20개 초과분도 함께 정리.)
function cleanAxisKeywords(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const term = String(item ?? "").trim();
    if (term.length >= 2 && term.length <= 40 && !out.includes(term)) out.push(term);
  }
  return out.slice(0, 20);
}

/** 저장값이 스키마를 벗어나면 빈 설정으로 강등 — 축은 반쯤 깨진 채 쓰면 안 된다.
 *  단 키워드는 축의 뼈대가 아니라 보조 어휘라, 파이프라인과 동일하게 위반
 *  키워드만 버리고 축은 살린다 — 키워드 한 개 때문에 전체가 강등되면 생성물
 *  (value_axis 태그)과 설정 화면이 어긋난다. */
export function parseValueAxesSetting(raw: unknown): ValueAxesSetting {
  if (raw == null) return EMPTY_VALUE_AXES;
  let candidate = raw;
  if (typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).brand_axes)) {
    const r = raw as Record<string, unknown>;
    candidate = {
      ...r,
      brand_axes: (r.brand_axes as unknown[]).map((axis) =>
        axis && typeof axis === "object"
          ? { ...(axis as Record<string, unknown>), keywords: cleanAxisKeywords((axis as Record<string, unknown>).keywords) }
          : axis,
      ),
    };
  }
  const parsed = ValueAxesSettingSchema.safeParse(candidate);
  if (!parsed.success) {
    console.warn("[value-axes] invalid stored setting, falling back to empty", parsed.error.issues[0]);
    return EMPTY_VALUE_AXES;
  }
  return parsed.data;
}

async function brandConfigPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "brand_config.json");
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next root
    }
  }
  const remote = path.posix.join("brands", slug, "brand_config.json");
  if (await artifactFileExists(remote)) return remote;
  return null;
}

export async function readValueAxesFromFile(brand: string): Promise<ValueAxesSetting> {
  const p = await brandConfigPath(brand);
  if (!p) return EMPTY_VALUE_AXES;
  try {
    const raw = await readArtifactText(p);
    if (!raw) return EMPTY_VALUE_AXES;
    const config = JSON.parse(raw) as Record<string, unknown>;
    // 파이프라인 export 형태: value_axes = 브랜드 축 배열, value_axis_weights = 오버라이드
    return parseValueAxesSetting({
      brand_axes: config.value_axes ?? [],
      universal_weights: config.value_axis_weights ?? {},
    });
  } catch {
    return EMPTY_VALUE_AXES;
  }
}

async function getValueAxesUncached(brand: string): Promise<ValueAxesSetting> {
  if (!isValidSlug(brand)) return EMPTY_VALUE_AXES;
  if (supabaseEnabled()) {
    try {
      const { data, error } = await getServiceClient()
        .from("brands")
        .select("value_axes")
        .eq("slug", brand)
        .maybeSingle();
      if (error) throw error;
      if (data?.value_axes != null) return parseValueAxesSetting(data.value_axes);
      // 행 없음 또는 미설정 — 파일 폴백.
    } catch (e) {
      if (isMissingValueAxesStorage(e)) {
        console.warn("[value-axes] brands.value_axes 컬럼 없음, 파일 폴백:", e);
      } else {
        console.warn("[value-axes] Supabase 읽기 실패, 파일 폴백:", e);
      }
    }
  }
  return readValueAxesFromFile(brand);
}

const getValueAxesForRequest = cacheForRequest(getValueAxesUncached);

export async function getValueAxes(brand: string): Promise<ValueAxesSetting> {
  return getValueAxesForRequest(brand);
}

async function writeFileValueAxes(slug: string, setting: ValueAxesSetting): Promise<void> {
  const p = await brandConfigPath(slug);
  if (!p) throw new Error("brand_config.json not found");
  if (!path.isAbsolute(p)) throw new Error("remote brand artifacts are read-only; use the DB backend");
  await withFileLock(p, async () => {
    const raw = await readArtifactText(p);
    if (!raw) throw new Error("brand_config.json unreadable");
    const config = JSON.parse(raw) as Record<string, unknown>;
    config.value_axes = setting.brand_axes;
    config.value_axis_weights = setting.universal_weights;
    await atomicWriteJson(p, config);
  });
}

export async function updateValueAxes(
  brand: string,
  input: unknown,
): Promise<ValueAxesSetting> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const setting = ValueAxesSettingSchema.parse(input);

  if (supabaseEnabled()) {
    const sb = getServiceClient();
    const { data: existing, error: readError } = await sb
      .from("brands")
      .select("slug")
      .eq("slug", brand)
      .maybeSingle();
    if (readError && !isMissingValueAxesStorage(readError)) throw readError;
    if (!readError && existing) {
      const { error } = await sb
        .from("brands")
        .update({ value_axes: setting })
        .eq("slug", brand);
      if (error) {
        if (!isMissingValueAxesStorage(error)) throw error;
        console.warn("[value-axes] 컬럼 없음, 파일 폴백:", error);
      } else {
        return setting;
      }
    } else if (!readError && !existing) {
      // brands 행이 아직 없으면 설정만으로 행을 만들지 않는다 — 자사 설정
      // 저장(brand-settings)이 시드 책임을 진다. 파일에만 기록.
      console.warn("[value-axes] brands 행 없음 — 파일에만 저장");
    }
  }

  await writeFileValueAxes(brand, setting);
  return setting;
}

// 정본(Supabase) → brand_config.json 내보내기 (감사 전 export 경로에서 호출).
export async function exportValueAxesToConfig(
  brand: string,
): Promise<{ brand_axes: number; universal_overrides: number }> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const setting = await getValueAxes(brand);
  await writeFileValueAxes(brand, setting);
  return {
    brand_axes: setting.brand_axes.length,
    universal_overrides: Object.keys(setting.universal_weights).length,
  };
}
