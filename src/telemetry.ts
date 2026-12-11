import fs from "node:fs/promises";
import path from "node:path";

export type MissReason =
  | "call_unshipped_autoship"
  | "call_unshipped_blocked"
  | "inspect_uncached";

export interface TargetTelemetry {
  id: string;
  kind: "mcp" | "skill";
  hits: number;
  misses: number;
  lastMissedAt?: string | undefined;
  lastReason?: MissReason | undefined;
}

export interface TelemetryStore {
  version: 1;
  targets: Record<string, TargetTelemetry>;
}

const EMPTY_STORE: TelemetryStore = { version: 1, targets: {} };

export async function loadTelemetry(
  telemetryPath: string,
): Promise<TelemetryStore> {
  try {
    const raw = await fs.readFile(telemetryPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isTelemetryStore(parsed)) {
      return parsed;
    }
    return { version: 1, targets: {} };
  } catch {
    return { ...EMPTY_STORE, targets: {} };
  }
}

export async function saveTelemetry(
  telemetryPath: string,
  store: TelemetryStore,
): Promise<void> {
  await fs.mkdir(path.dirname(telemetryPath), { recursive: true });
  const tempPath = `${telemetryPath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(store, null, 2), "utf8");
  await fs.rename(tempPath, telemetryPath);
}

export function recordHit(
  store: TelemetryStore,
  id: string,
  kind: "mcp" | "skill",
): void {
  const entry = getOrCreateTarget(store, id, kind);
  entry.hits += 1;
}

export function recordMiss(
  store: TelemetryStore,
  id: string,
  kind: "mcp" | "skill",
  reason: MissReason,
): void {
  const entry = getOrCreateTarget(store, id, kind);
  entry.misses += 1;
  entry.lastMissedAt = new Date().toISOString();
  entry.lastReason = reason;
}

export function summarizeTelemetry(
  store: TelemetryStore,
  promoteMinMisses = 3,
): {
  totalRequests: number;
  totalMisses: number;
  overallMissRate: number;
  missesByTarget: Array<{
    id: string;
    kind: "mcp" | "skill";
    hits: number;
    misses: number;
    missRate: number;
    lastMissedAt?: string | undefined;
    lastReason?: MissReason | undefined;
  }>;
  promotionCandidates: Array<{
    id: string;
    kind: "mcp" | "skill";
    misses: number;
    recommendation: string;
  }>;
} {
  let totalRequests = 0;
  let totalMisses = 0;

  const missesByTarget = Object.values(store.targets)
    .map((target) => {
      const total = target.hits + target.misses;
      totalRequests += total;
      totalMisses += target.misses;
      const missRate = total > 0 ? round3(target.misses / total) : 0;
      return {
        id: target.id,
        kind: target.kind,
        hits: target.hits,
        misses: target.misses,
        missRate,
        lastMissedAt: target.lastMissedAt,
        lastReason: target.lastReason,
      };
    })
    .filter((item) => item.misses > 0)
    .sort((a, b) => b.misses - a.misses || a.id.localeCompare(b.id));

  const promotionCandidates = missesByTarget
    .filter((item) => item.misses >= promoteMinMisses)
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      misses: item.misses,
      recommendation: `Missed ${item.misses} time(s) while parked; consider promoting "${item.id}" to your default active set or a core bundle.`,
    }));

  return {
    totalRequests,
    totalMisses,
    overallMissRate:
      totalRequests > 0 ? round3(totalMisses / totalRequests) : 0,
    missesByTarget,
    promotionCandidates,
  };
}

function getOrCreateTarget(
  store: TelemetryStore,
  id: string,
  kind: "mcp" | "skill",
): TargetTelemetry {
  const key = `${kind}:${id}`;
  const existing = store.targets[key];
  if (existing) {
    return existing;
  }
  const created: TargetTelemetry = { id, kind, hits: 0, misses: 0 };
  store.targets[key] = created;
  return created;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isTelemetryStore(value: unknown): value is TelemetryStore {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj["version"] === 1 &&
    typeof obj["targets"] === "object" &&
    obj["targets"] !== null
  );
}
