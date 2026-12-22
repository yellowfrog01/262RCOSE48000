import Papa from "papaparse";
import { z } from "zod";
import { ByPromptSchema, type ByPrompt } from "@/types";
import { readRunArtifact, type RunMetricRow } from ".";

function parsePayloadByPromptRows(payload: unknown): ByPrompt[] {
  const rows = (payload as { csv?: { by_prompt?: unknown[] } } | null)?.csv?.by_prompt ?? [];
  return rows
    .map((row) => ByPromptSchema.safeParse(row))
    .filter((row): row is z.SafeParseSuccess<ByPrompt> => row.success)
    .map((row) => row.data);
}

function parseByPromptCsvText(raw: string | null, label: string): ByPrompt[] {
  if (!raw) return [];
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed = Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
    transformHeader: (h) => h.trim(),
  });
  return (parsed.data as unknown[])
    .map((row) => {
      const result = ByPromptSchema.safeParse(row);
      if (!result.success) {
        console.warn(`[db] row failed validation in ${label}:`, result.error.flatten());
      }
      return result;
    })
    .filter((row): row is z.SafeParseSuccess<ByPrompt> => row.success)
    .map((row) => row.data);
}

export async function loadByPromptRowsForMetric(brand: string, metric: RunMetricRow): Promise<ByPrompt[]> {
  const payloadRows = parsePayloadByPromptRows(metric.payload);
  if (payloadRows.length > 0) return payloadRows;

  const scope = metric.scope || "primary";
  const relPath = `dashboard/${scope}/by_prompt.csv`;
  const raw = await readRunArtifact(brand, metric.run_id, relPath);
  return parseByPromptCsvText(raw, `${brand}/${metric.run_id}/${relPath}`);
}
