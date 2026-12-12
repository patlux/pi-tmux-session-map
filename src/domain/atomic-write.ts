import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { mappedPaneIdentity, mappedSessionFile } from "./session-mapping.ts";

let atomicWriteCounter = 0;

export type CleanupResult = {
  scanned: number;
  removed: number;
};

export async function ensureDirectory(dir: string, mode = 0o700): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
}

function nextTempPath(file: string): string {
  atomicWriteCounter += 1;
  return join(dirname(file), `${basename(file)}.tmp-${process.pid}-${atomicWriteCounter}`);
}

export async function writeAtomic(file: string, data: string, mode: number): Promise<void> {
  const tmp = nextTempPath(file);
  let renamed = false;
  try {
    await writeFile(tmp, data, { mode });
    await rename(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tmp, { force: true });
    }
  }
}

/**
 * Publish `file` with its complete content only if it does not exist yet.
 * Returns false when another writer published it first; its content is kept.
 */
export async function writeAtomicExclusive(file: string, data: string, mode: number): Promise<boolean> {
  const tmp = nextTempPath(file);
  try {
    await writeFile(tmp, data, { mode });
    try {
      await link(tmp, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw error;
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function cleanupStaleTempFiles(
  dir: string,
  maxAgeMs: number,
  nowMs = Date.now(),
): Promise<CleanupResult> {
  if (maxAgeMs <= 0) {
    return { scanned: 0, removed: 0 };
  }

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { scanned: 0, removed: 0 };
  }

  let scanned = 0;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.includes(".tmp-")) {
      continue;
    }
    scanned += 1;
    const path = join(dir, entry);
    try {
      const info = await stat(path);
      if (nowMs - info.mtimeMs <= maxAgeMs) {
        continue;
      }
      await rm(path, { force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup only.
    }
  }
  return { scanned, removed };
}

export async function cleanupSupersededStatusFiles(
  dir: string,
  currentFileName: string,
  paneId: string,
): Promise<CleanupResult> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { scanned: 0, removed: 0 };
  }

  let scanned = 0;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json") || entry === currentFileName) {
      continue;
    }
    scanned += 1;
    const path = join(dir, entry);
    try {
      const payload = JSON.parse(await readFile(path, "utf8"));
      if (payload?.pane_id !== paneId) {
        continue;
      }
      await rm(path, { force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup only; malformed files are ignored here and skipped
      // by tws when read.
    }
  }
  return { scanned, removed };
}

export async function cleanupSupersededSessionMappings(
  dir: string,
  currentFileNames: string | readonly string[],
  sessionFile: string,
  paneIdentity?: { paneId: string; tmuxServerPid: string },
): Promise<CleanupResult> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { scanned: 0, removed: 0 };
  }

  const retained = new Set(
    typeof currentFileNames === "string" ? [currentFileNames] : currentFileNames,
  );
  let scanned = 0;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".session") || retained.has(entry)) {
      continue;
    }
    scanned += 1;
    const path = join(dir, entry);
    try {
      const content = await readFile(path, "utf8");
      // A Pi session and a live tmux pane id each have one current owner. A
      // match on either identity proves this is an old key or alias, but only
      // after the caller has atomically published the replacement files.
      const sameSession = mappedSessionFile(content) === sessionFile;
      const mappedIdentity = mappedPaneIdentity(content);
      const samePane = paneIdentity !== undefined
        && mappedIdentity?.paneId === paneIdentity.paneId
        && mappedIdentity.tmuxServerPid === paneIdentity.tmuxServerPid;
      if (!sameSession && !samePane) {
        continue;
      }
      await rm(path, { force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup only.
    }
  }
  return { scanned, removed };
}

export type StaleMappingCleanupOptions = {
  liveTmuxServerPid?: string | null;
  isServerAlive?: (pid: string) => boolean;
  paneIdAliasMaxAgeMs?: number;
};

function defaultIsServerAlive(pidText: string): boolean {
  if (!/^[1-9][0-9]*$/.test(pidText)) {
    return true;
  }
  const pid = Number.parseInt(pidText, 10);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH");
  }
}

export async function cleanupStaleSessionMappings(
  dir: string,
  maxAgeMs: number,
  nowMs = Date.now(),
  options: StaleMappingCleanupOptions = {},
): Promise<CleanupResult> {
  if (maxAgeMs <= 0) {
    return { scanned: 0, removed: 0 };
  }

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { scanned: 0, removed: 0 };
  }

  const liveServerPid = options.liveTmuxServerPid ?? null;
  const isServerAlive = options.isServerAlive ?? defaultIsServerAlive;
  const paneIdAliasMaxAgeMs = options.paneIdAliasMaxAgeMs ?? 60 * 60 * 1000;

  let scanned = 0;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".session")) {
      continue;
    }
    scanned += 1;
    const path = join(dir, entry);
    try {
      const info = await stat(path);
      const ageMs = nowMs - info.mtimeMs;
      const isPaneIdAlias = entry.startsWith("pane-id-");
      if (ageMs <= maxAgeMs && !(isPaneIdAlias && liveServerPid !== null && ageMs > paneIdAliasMaxAgeMs)) {
        continue;
      }

      const content = await readFile(path, "utf8");
      const mappedIdentity = mappedPaneIdentity(content);
      // `pane-id-*` aliases only track live renumbering within one tmux server
      // incarnation; once that server PID is gone they can never match again.
      if (
        isPaneIdAlias
        && mappedIdentity !== undefined
        && liveServerPid !== null
        && mappedIdentity.tmuxServerPid !== liveServerPid
        && !isServerAlive(mappedIdentity.tmuxServerPid)
      ) {
        await rm(path, { force: true });
        removed += 1;
        continue;
      }

      if (ageMs <= maxAgeMs) {
        continue;
      }

      // Old schema-3 mappings belonging to a dead tmux server can be pruned
      // even when the archived JSONL file still exists on disk.
      if (
        mappedIdentity !== undefined
        && liveServerPid !== null
        && mappedIdentity.tmuxServerPid !== liveServerPid
        && !isServerAlive(mappedIdentity.tmuxServerPid)
      ) {
        await rm(path, { force: true });
        removed += 1;
        continue;
      }

      const sessionFile = mappedSessionFile(content) ?? "";
      if (sessionFile !== "") {
        try {
          await stat(sessionFile);
          continue;
        } catch {
          // Missing target session file means the mapping is stale.
        }
      }

      await rm(path, { force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup only.
    }
  }
  return { scanned, removed };
}
