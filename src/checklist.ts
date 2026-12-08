import fs from "node:fs/promises";
import path from "node:path";
import type { ChecklistFile } from "./types.js";

export function getSessionDir(runtimeDir: string, sessionId: string): string {
  return path.join(runtimeDir, sessionId);
}

export function getChecklistPath(
  runtimeDir: string,
  sessionId: string,
): string {
  return path.join(getSessionDir(runtimeDir, sessionId), "checklist.json");
}

export async function readChecklist(
  runtimeDir: string,
  sessionId: string,
): Promise<ChecklistFile | null> {
  const filePath = getChecklistPath(runtimeDir, sessionId);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isChecklistFile(parsed)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeChecklist(
  runtimeDir: string,
  checklist: ChecklistFile,
): Promise<string> {
  const sessionDir = getSessionDir(runtimeDir, checklist.sessionId);
  await fs.mkdir(sessionDir, { recursive: true });
  const targetPath = path.join(sessionDir, "checklist.json");
  const tempPath = path.join(sessionDir, `.checklist.${process.pid}.tmp`);
  await fs.writeFile(tempPath, JSON.stringify(checklist, null, 2), "utf8");
  await fs.rename(tempPath, targetPath);
  return targetPath;
}

export async function deleteSessionDir(
  runtimeDir: string,
  sessionId: string,
): Promise<void> {
  const sessionDir = getSessionDir(runtimeDir, sessionId);
  await fs.rm(sessionDir, { recursive: true, force: true });
}

/**
 * Sweep stale session directories left behind by crashed broker processes.
 * Only removes directories whose recorded `brokerPid` is no longer alive.
 */
export async function sweepStaleRuntimeDirs(
  runtimeDir: string,
  currentSessionId: string,
): Promise<number> {
  let entries;
  try {
    entries = await fs.readdir(runtimeDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let swept = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentSessionId) {
      continue;
    }
    const existing = await readChecklist(runtimeDir, entry.name);
    if (!existing || !isPidAlive(existing.brokerPid)) {
      await deleteSessionDir(runtimeDir, entry.name);
      swept += 1;
    }
  }
  return swept;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isChecklistFile(value: unknown): value is ChecklistFile {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["sessionId"] === "string" &&
    typeof candidate["brokerPid"] === "number" &&
    (candidate["taskState"] === "active" ||
      candidate["taskState"] === "siloed") &&
    typeof candidate["checkedItems"] === "object" &&
    candidate["checkedItems"] !== null
  );
}
