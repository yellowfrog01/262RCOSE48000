import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Durably replace a file so readers never observe a partially written payload. */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, "wx");
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, filePath);
    try {
      const directoryHandle = await fs.open(directory, "r");
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch {
      // Some filesystems do not support directory fsync; the atomic rename still holds.
    }
  } finally {
    await handle?.close().catch(() => undefined);
    await fs.unlink(tempPath).catch(() => undefined);
  }
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export interface FileLockOptions {
  timeoutMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serialize read-modify-write operations across Node processes.
 * Atomic rename protects readers from partial files; this lock additionally
 * prevents two writers from both reading the same old value and losing one update.
 */
export async function withFileLock<T>(
  filePath: string,
  task: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const lockPath = path.join(directory, `.${path.basename(filePath)}.lock`);
  const token = `${process.pid}:${randomUUID()}`;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  let handle: FileHandle | null = null;

  while (!handle) {
    let candidate: FileHandle | null = null;
    try {
      candidate = await fs.open(lockPath, "wx");
      await candidate.writeFile(`${token}\n${new Date().toISOString()}\n`);
      await candidate.sync();
      handle = candidate;
      candidate = null;
    } catch (error) {
      await candidate?.close().catch(() => undefined);
      if (candidate) await fs.unlink(lockPath).catch(() => undefined);
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new Error(
          `file lock timeout: ${path.basename(filePath)}; ` +
            `inspect ${path.basename(lockPath)} before manual removal`,
        );
      }
      await delay(20 + Math.floor(Math.random() * 20));
    }
  }

  try {
    return await task();
  } finally {
    await handle.close().catch(() => undefined);
    try {
      const owner = await fs.readFile(lockPath, "utf8");
      if (owner.startsWith(`${token}\n`)) await fs.unlink(lockPath);
    } catch {
      // A stale-lock recovery may already have removed it.
    }
  }
}
