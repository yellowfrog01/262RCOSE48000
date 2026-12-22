import fs from "node:fs/promises";
import path from "node:path";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeRunId(value: string): boolean {
  return RUN_ID_PATTERN.test(value) && path.basename(value) === value;
}

/** Resolve an existing direct run child while rejecting traversal and symlinks. */
export async function resolveExistingRunDirectory(
  runsDirectory: string,
  runId: string,
): Promise<string | null> {
  if (!isSafeRunId(runId)) return null;
  try {
    const root = await fs.realpath(runsDirectory);
    const candidate = path.join(root, runId);
    const metadata = await fs.lstat(candidate);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) return null;
    const resolved = await fs.realpath(candidate);
    return path.dirname(resolved) === root ? resolved : null;
  } catch {
    return null;
  }
}
