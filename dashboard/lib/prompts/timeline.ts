import { getServiceClient } from "../supabase";
import { assertDbBackendReady } from "../runs";

type PromptResultPayload = Record<string, unknown>;

export interface PromptTimelineRow {
  run_id: string;
  published_at: string | null;
  engine: string;
  run_number: number;
  surfacing_outcome: string | null;
  h2h_verdict: string | null;
  our_brand_recommended: boolean | null;
  our_brand_rank: number | null;
  sentiment_to_brand: string | null;
  mention_brand: string | null;
  win_loss_draw: string | null;
  prompt_text_hash: string | null;
  cited_domains: string[];
}

function payloadText(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== "object") return null;
  const value = (payload as PromptResultPayload)[key];
  const text = String(value ?? "").trim();
  return text || null;
}

function auditRunPublishedAt(value: unknown): string | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== "object") return null;
  const publishedAt = (row as { published_at?: unknown }).published_at;
  return typeof publishedAt === "string" ? publishedAt : null;
}

export async function getPromptTimeline(brand: string, promptId: string): Promise<PromptTimelineRow[]> {
  assertDbBackendReady();
  const { data, error } = await getServiceClient()
    .from("prompt_results")
    .select(
      [
        "run_id",
        "engine",
        "run_number",
        "surfacing_outcome",
        "h2h_verdict",
        "our_brand_recommended",
        "our_brand_rank",
        "prompt_text_hash",
        "cited_domains",
        "payload",
        "audit_runs!inner(published_at,status)",
      ].join(","),
    )
    .eq("brand_slug", brand)
    .eq("prompt_id", promptId)
    .eq("audit_runs.status", "published");
  if (error) throw error;

  return (data ?? [])
    .map((row: any): PromptTimelineRow => ({
      run_id: String(row.run_id ?? ""),
      published_at: auditRunPublishedAt(row.audit_runs),
      engine: String(row.engine ?? ""),
      run_number: Number(row.run_number ?? 0),
      surfacing_outcome: row.surfacing_outcome == null ? null : String(row.surfacing_outcome),
      h2h_verdict: row.h2h_verdict == null ? null : String(row.h2h_verdict),
      our_brand_recommended:
        row.our_brand_recommended == null ? null : Boolean(row.our_brand_recommended),
      our_brand_rank: row.our_brand_rank == null ? null : Number(row.our_brand_rank),
      sentiment_to_brand: payloadText(row.payload, "sentiment_to_brand"),
      mention_brand: payloadText(row.payload, "mention_brand"),
      win_loss_draw: payloadText(row.payload, "win_loss_draw"),
      prompt_text_hash: row.prompt_text_hash == null ? null : String(row.prompt_text_hash),
      cited_domains: Array.isArray(row.cited_domains)
        ? row.cited_domains.map(String).filter(Boolean)
        : [],
    }))
    .filter((row) => row.run_id)
    .sort(
      (a, b) =>
        (a.published_at ?? a.run_id).localeCompare(b.published_at ?? b.run_id) ||
        a.run_id.localeCompare(b.run_id) ||
        a.engine.localeCompare(b.engine) ||
        a.run_number - b.run_number,
    );
}

export function latestPromptTextChangeRun(timeline: PromptTimelineRow[]): string | null {
  const byRun = new Map<string, string | null>();
  for (const row of timeline) {
    if (!byRun.has(row.run_id) && row.prompt_text_hash) {
      byRun.set(row.run_id, row.prompt_text_hash);
    }
  }
  const runs = Array.from(byRun.entries());
  if (runs.length < 2) return null;
  const previous = runs[runs.length - 2];
  const current = runs[runs.length - 1];
  if (!previous?.[1] || !current?.[1] || previous[1] === current[1]) return null;
  return current[0];
}
