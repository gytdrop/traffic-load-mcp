import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrafficBroker } from "../src/broker.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MCP_PATH = path.resolve(HERE, "fixtures", "mock-mcp.mjs");

describe("Miss-rate telemetry and promotion candidates", () => {
  let tempRoot: string;
  let registryPath: string;
  let skillsDir: string;
  let runtimeDir: string;
  let broker: TrafficBroker;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "traffic-telemetry-"));
    registryPath = path.join(tempRoot, "registry.json");
    skillsDir = path.join(tempRoot, "skills");
    runtimeDir = path.join(tempRoot, "runtime");

    await fs.writeFile(
      registryPath,
      JSON.stringify(
        {
          version: 1,
          mcps: {
            "mock-mcp": {
              transport: "stdio",
              command: process.execPath,
              args: [MOCK_MCP_PATH],
              summary: "Mock MCP",
            },
          },
          slices: {},
          bundles: {},
        },
        null,
        2,
      ),
      "utf8",
    );

    broker = new TrafficBroker({
      registryPath,
      skillsDir,
      runtimeDir,
      sessionId: "telemetry-session",
      idleTtlSec: 60,
      graceKillMs: 500,
    });
    await broker.initialize();
  });

  afterEach(async () => {
    await broker.shutdown();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("tracks unshipped call/inspect misses, hits, and promotion candidates across restarts", async () => {
    // 1. Inspect while uncached -> miss
    await broker.inspect({ mcp: "mock-mcp" });

    // 2. Call while unshipped with autoShip=false -> miss + error
    await expect(
      broker.call({ mcp: "mock-mcp", tool: "echo", autoShip: false }),
    ).rejects.toThrow(/in the silo/i);

    // 3. Call while unshipped with autoShip=true -> miss + auto-ship
    await broker.call({
      mcp: "mock-mcp",
      tool: "echo",
      arguments: { message: "hi" },
    });

    // 4. Subsequent call while shipped -> hit
    await broker.call({
      mcp: "mock-mcp",
      tool: "echo",
      arguments: { message: "again" },
    });

    const report = await broker.audit({ promoteMinMisses: 3 });
    expect(report.telemetry.totalRequests).toBe(4);
    expect(report.telemetry.totalMisses).toBe(3);
    expect(report.telemetry.overallMissRate).toBe(0.75);
    expect(report.telemetry.promotionCandidates).toHaveLength(1);
    expect(report.telemetry.promotionCandidates[0]?.id).toBe("mock-mcp");

    // 5. Verify telemetry persists across a fresh broker instance
    await broker.shutdown();
    const restarted = new TrafficBroker({
      registryPath,
      skillsDir,
      runtimeDir,
      sessionId: "telemetry-session-2",
      idleTtlSec: 60,
      graceKillMs: 500,
    });
    await restarted.initialize();
    const persisted = await restarted.audit({ promoteMinMisses: 3 });
    expect(persisted.telemetry.totalMisses).toBe(3);
    await restarted.shutdown();
  });
});
