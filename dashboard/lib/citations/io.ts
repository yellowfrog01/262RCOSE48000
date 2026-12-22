import path from "node:path";
import Papa from "papaparse";
import { z } from "zod";
import { ParsedRunSchema, type ParsedRun } from "@/types";
import { readCsv } from "../csv";
import { artifactFileStamp, readArtifactText } from "../runs/artifacts";
import { parseDbRunPath, readRunArtifact } from "../runs";
import type { CitationSummary } from "./types";

export type FileSignature = { mtimeMs: number; size: number };
export type CitationSummaryCacheEntry = {
  raw: FileSignature | null;
  parsed: FileSignature | null;
  pages: FileSignature | null;
  value: CitationSummary | null;
};

export const citationSummaryCache = new Map<string, CitationSummaryCacheEntry>();

export async function signatureOf(filePath: string): Promise<FileSignature | null> {
  return artifactFileStamp(filePath);
}

export async function resultFileSignature(resultsDir: string, fileName: string): Promise<FileSignature | null> {
  const db = parseDbRunPath(resultsDir);
  if (!db) return signatureOf(path.join(resultsDir, fileName));
  const text = await readRunArtifact(db.brand, db.runId, fileName);
  return text ? { mtimeMs: 0, size: text.length } : null;
}

export async function readResultFileText(resultsDir: string, fileName: string): Promise<string | null> {
  const db = parseDbRunPath(resultsDir);
  if (db) return readRunArtifact(db.brand, db.runId, fileName);
  return readArtifactText(path.join(resultsDir, fileName));
}

export async function readDashboardFileText(resultsDir: string, fileName: string): Promise<string | null> {
  const db = parseDbRunPath(resultsDir);
  if (!db) return readArtifactText(path.join(resultsDir, "dashboard", fileName));
  const scopes = Array.from(new Set([db.scope, "primary", "all"].filter(Boolean) as string[]));
  for (const scope of scopes) {
    const text = await readRunArtifact(db.brand, db.runId, `dashboard/${scope}/${fileName}`);
    if (text) return text;
  }
  return null;
}

export async function readParsedRows(resultsDir: string, fileName: string): Promise<ParsedRun[]> {
  const db = parseDbRunPath(resultsDir);
  if (!db) return (await readCsv(path.join(resultsDir, fileName), ParsedRunSchema)) ?? [];
  const raw = await readResultFileText(resultsDir, fileName);
  if (!raw) return [];
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed = Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
    transformHeader: (h) => h.trim(),
  });
  return (parsed.data as unknown[])
    .map((row) => ParsedRunSchema.safeParse(row))
    .filter((row): row is z.SafeParseSuccess<ParsedRun> => row.success)
    .map((row) => row.data);
}

export function sameSignature(a: FileSignature | null, b: FileSignature | null): boolean {
  if (!a || !b) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}
