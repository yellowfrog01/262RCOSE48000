import path from "node:path";
import fs from "node:fs/promises";
import { brandDir } from "../paths";
import { supabaseEnabled, getServiceClient } from "../supabase";

// 프롬프트별 "측정 중단" 플래그 — Supabase prompts 테이블 active = false 또는 results/measurement_paused.json { paused: string[] }.
// 중단된 프롬프트는 다음 audit에서 호출을 건너뛰고 마지막 값만 보관(표시).
export async function loadPausedPrompts(brand: string): Promise<string[]> {
  if (supabaseEnabled()) {
    try {
      const { data, error } = await getServiceClient()
        .from("prompts")
        .select("prompt_id")
        .eq("brand_slug", brand)
        .eq("active", false);
      if (error) throw error;
      if (data) {
        return data.map((x: any) => String(x.prompt_id));
      }
    } catch (e) {
      console.warn("[measurement] Supabase 읽기 실패, 파일 폴백:", e);
    }
  }

  const dir = await brandDir(brand);
  if (!dir) return [];
  const p = path.join(dir, "..", "measurement_paused.json");
  try {
    const data = JSON.parse(await fs.readFile(p, "utf8"));
    return Array.isArray(data?.paused)
      ? data.paused.filter((x: unknown): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}
