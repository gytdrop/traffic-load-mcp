import os from "node:os";
import path from "node:path";
import type { BrokerConfig } from "./types.js";

/** Expand leading `~` or `~/` to the current user's home directory. */
export function expandHome(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

/** Sanitize session IDs so they map safely to a single directory segment. */
export function sanitizeSessionId(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : `pid-${process.pid}`;
}

export function resolveBrokerConfig(
  overrides: Partial<BrokerConfig> = {},
): BrokerConfig {
  const baseTrafficDir = path.join(os.homedir(), ".gemini", "traffic-load");
  const envSession = process.env["TRAFFIC_SESSION_ID"] ?? `pid-${process.pid}`;
  const rawIdle = Number(process.env["TRAFFIC_IDLE_TTL_SEC"] ?? "60");
  const idleTtlSec = Number.isFinite(rawIdle) && rawIdle > 0 ? rawIdle : 60;

  return {
    registryPath: expandHome(
      overrides.registryPath ??
        process.env["TRAFFIC_REGISTRY"] ??
        path.join(baseTrafficDir, "registry.json"),
    ),
    skillsDir: expandHome(
      overrides.skillsDir ??
        process.env["TRAFFIC_SKILLS_DIR"] ??
        path.join(baseTrafficDir, "skills"),
    ),
    runtimeDir: expandHome(
      overrides.runtimeDir ??
        process.env["TRAFFIC_RUNTIME_DIR"] ??
        path.join(os.tmpdir(), "traffic-load"),
    ),
    sessionId: sanitizeSessionId(overrides.sessionId ?? envSession),
    idleTtlSec: overrides.idleTtlSec ?? idleTtlSec,
    graceKillMs: overrides.graceKillMs ?? 2000,
  };
}
