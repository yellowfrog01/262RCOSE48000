import { z } from "zod";
import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";

export const WORK_LOG_KINDS = [
  { value: "site_fix", label: "사이트 개선" },
  { value: "placement", label: "외부 게재" },
  { value: "entity", label: "엔티티·프로필 정비" },
  { value: "consulting", label: "전략·미팅" },
  { value: "other", label: "기타" },
] as const;

export type WorkLogKind = (typeof WORK_LOG_KINDS)[number]["value"];

export const WorkLogCreateSchema = z
  .object({
    kind: z.enum(["site_fix", "placement", "entity", "consulting", "other"]),
    title: z.string().trim().min(1).max(200),
    detail: z.string().trim().max(2000).default(""),
    link_url: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .url()
      .refine((value) => /^https?:\/\//.test(value), {
        message: "link_url must use http or https",
      })
      .nullable()
      .default(null),
    happened_on: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "happened_on must be YYYY-MM-DD"),
  })
  .strict();

export type WorkLogCreate = z.infer<typeof WorkLogCreateSchema>;

export interface WorkLogEntry {
  id: string;
  kind: WorkLogKind;
  title: string;
  detail: string;
  link_url: string | null;
  happened_on: string;
  created_at: string;
}

const LOG_COLUMNS = "id, kind, title, detail, link_url, happened_on, created_at";

type SupabaseError = { code?: string; message?: string };

function isMissingTable(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42P01" ||
    candidate?.code === "PGRST204" ||
    candidate?.code === "PGRST205" ||
    (message.includes("brand_work_logs") &&
      (message.includes("does not exist") || message.includes("schema cache")))
  );
}

function parseEntry(row: Record<string, unknown>): WorkLogEntry {
  return {
    id: String(row.id ?? ""),
    kind: (row.kind as WorkLogKind) ?? "other",
    title: String(row.title ?? ""),
    detail: String(row.detail ?? ""),
    link_url: row.link_url == null ? null : String(row.link_url),
    happened_on: String(row.happened_on ?? ""),
    created_at: String(row.created_at ?? ""),
  };
}

/** 0016 미적용·Supabase 미설정이면 빈 목록으로 조용히 내려간다. */
export async function listWorkLogs(
  brand: string,
  limit = 30,
): Promise<WorkLogEntry[]> {
  if (!isValidSlug(brand) || !supabaseEnabled()) return [];
  const { data, error } = await getServiceClient()
    .from("brand_work_logs")
    .select(LOG_COLUMNS)
    .eq("brand_slug", brand)
    .order("happened_on", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
  return ((data ?? []) as Record<string, unknown>[]).map(parseEntry);
}

export async function createWorkLog(
  brand: string,
  actorId: string,
  input: WorkLogCreate,
): Promise<WorkLogEntry> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const safeInput = WorkLogCreateSchema.parse(input);
  const { data, error } = await getServiceClient()
    .from("brand_work_logs")
    .insert({ brand_slug: brand, created_by: actorId, ...safeInput })
    .select(LOG_COLUMNS)
    .single();
  if (error) throw error;
  return parseEntry(data as Record<string, unknown>);
}

export async function deleteWorkLog(brand: string, id: string): Promise<void> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const { error } = await getServiceClient()
    .from("brand_work_logs")
    .delete()
    .eq("brand_slug", brand)
    .eq("id", id);
  if (error) throw error;
}
