import Papa from "papaparse";
import { z } from "zod";
import { artifactFileStamp, readArtifactText } from "./runs/artifacts";

type CacheEntry<T> = {
  mtimeMs: number;
  size: number;
  value: T;
};

const csvCache = new Map<string, CacheEntry<unknown[] | null>>();
const jsonCache = new Map<string, CacheEntry<unknown | null>>();
const csvInFlight = new Map<string, Promise<unknown[] | null>>();
const jsonInFlight = new Map<string, Promise<unknown | null>>();

async function fileStamp(filePath: string): Promise<{ mtimeMs: number; size: number } | null> {
  return artifactFileStamp(filePath);
}

export async function readCsv<S extends z.ZodTypeAny>(
  filePath: string,
  schema: S,
): Promise<z.infer<S>[] | null> {
  const stamp = await fileStamp(filePath);
  if (!stamp) return null;

  const cached = csvCache.get(filePath);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return cached.value as z.infer<S>[] | null;
  }
  const key = `${filePath}\u0000${stamp.mtimeMs}\u0000${stamp.size}`;
  const inFlight = csvInFlight.get(key);
  if (inFlight) return (await inFlight) as z.infer<S>[] | null;

  const pending = (async (): Promise<z.infer<S>[] | null> => {
    let raw = (await readArtifactText(filePath)) ?? "";
    if (!raw) return null;
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

    const parsed = Papa.parse(raw, {
      header: true,
      skipEmptyLines: true,
      dynamicTyping: false,
      transformHeader: (h) => h.trim(),
    });
    const out: z.infer<S>[] = [];
    for (const row of parsed.data as unknown[]) {
      const result = schema.safeParse(row);
      if (result.success) out.push(result.data as z.infer<S>);
      else console.warn(`[csv] row failed validation in ${filePath}:`, result.error.flatten());
    }
    csvCache.set(filePath, { ...stamp, value: out });
    return out;
  })();
  csvInFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    csvInFlight.delete(key);
  }
}

export async function readJson<S extends z.ZodTypeAny>(
  filePath: string,
  schema: S,
): Promise<z.infer<S> | null> {
  const stamp = await fileStamp(filePath);
  if (!stamp) return null;

  const cached = jsonCache.get(filePath);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return cached.value as z.infer<S> | null;
  }
  const key = `${filePath}\u0000${stamp.mtimeMs}\u0000${stamp.size}`;
  const inFlight = jsonInFlight.get(key);
  if (inFlight) return (await inFlight) as z.infer<S> | null;

  const pending = (async (): Promise<z.infer<S> | null> => {
    const raw = (await readArtifactText(filePath)) ?? "";
    if (!raw) return null;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return null;
    }
    const result = schema.safeParse(json);
    if (!result.success) {
      console.warn(`[json] validation failed in ${filePath}:`, result.error.flatten());
      return null;
    }
    const value = result.data as z.infer<S>;
    jsonCache.set(filePath, { ...stamp, value });
    return value;
  })();
  jsonInFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    jsonInFlight.delete(key);
  }
}
