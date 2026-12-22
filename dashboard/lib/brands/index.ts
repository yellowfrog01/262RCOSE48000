import fs from "node:fs/promises";
import path from "node:path";
import { brandsRoots, isValidSlug } from "../paths";
import { listArtifactBrands } from "../runs/artifacts";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { isDbBackend } from "../runs";

export async function listBrands(): Promise<string[]> {
  const seen = new Set<string>();
  if (isDbBackend()) {
    if (!supabaseEnabled()) {
      throw new Error("DATA_BACKEND=db 이지만 Supabase 환경변수가 설정되지 않았습니다.");
    }
    const { data, error } = await getServiceClient()
      .from("brands")
      .select("slug")
      .eq("status", "active")
      .not("latest_published_run_id", "is", null)
      .order("slug", { ascending: true });
    if (error) throw error;
    for (const row of data ?? []) {
      const slug = String(row.slug ?? "").trim();
      if (isValidSlug(slug)) seen.add(slug);
    }
    return Array.from(seen).sort();
  }

  if (supabaseEnabled()) {
    try {
      const { data, error } = await getServiceClient()
        .from("brands")
        .select("slug, latest_published_run_id, status")
        .eq("status", "active")
        .order("slug", { ascending: true });
      if (!error && data) {
        for (const row of data) {
          const slug = String(row.slug ?? "").trim();
          if (isValidSlug(slug) && row.latest_published_run_id) seen.add(slug);
        }
      }
    } catch (e) {
      console.warn("[brands] Supabase 브랜드 목록 읽기 실패, 파일/Storage 폴백:", e);
    }
  }

  for (const root of brandsRoots()) {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!isValidSlug(name)) continue;
      const dashboardPath = path.join(root, name, "results", "dashboard");
      try {
        const stat = await fs.stat(dashboardPath);
        if (stat.isDirectory()) seen.add(name);
      } catch {
        // skip
      }
    }
  }
  for (const name of await listArtifactBrands()) {
    if (isValidSlug(name)) seen.add(name);
  }
  return Array.from(seen).sort();
}
