import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrafficBroker } from "../src/broker.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MCP_PATH = path.resolve(HERE, "fixtures", "mock-mcp.mjs");

describe("Virtual Slicing, Safety Denylists & traffic_audit", () => {
  let tempRoot: string;
  let registryPath: string;
  let skillsDir: string;
  let runtimeDir: string;
  let broker: TrafficBroker;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "traffic-slice-test-"));
    registryPath = path.join(tempRoot, "registry.json");
    skillsDir = path.join(tempRoot, "skills");
    runtimeDir = path.join(tempRoot, "runtime");

    await fs.writeFile(
      registryPath,
      JSON.stringify(
        {
          version: 1,
          globalExclude: ["*delete*", "*drop*"],
          mcps: {
            "mock-mono": {
              transport: "stdio",
              command: process.execPath,
              args: [MOCK_MCP_PATH],
              tags: ["demo"],
              summary: "Mock monolith",
            },
          },
          slices: {
            "mock-echo-only": {
              target: "mock-mono",
              include: ["echo"],
              tags: ["read-only"],
              summary: "Only exposes echo",
            },
            "mock-no-add": {
              target: "mock-mono",
              exclude: ["add"],
              summary: "Blocks add via denylist",
            },
          },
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
      sessionId: "slice-session",
      idleTtlSec: 60,
      graceKillMs: 500,
    });
    await broker.initialize();
  });

  afterEach(async () => {
    await broker.shutdown();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("exposes only sliced tools on ship & inspect and blocks disallowed calls", async () => {
    const shipped = await broker.ship({ mcps: ["mock-echo-only"] });
    expect(shipped.shippedMcps[0]?.tools.map((t) => t.name)).toEqual(["echo"]);

    const inspected = await broker.inspect({ mcp: "mock-no-add" });
    expect(inspected.tools.map((t) => t.name)).toEqual(["echo"]);

    const echoRes = (await broker.call({
      mcp: "mock-echo-only",
      tool: "echo",
      arguments: { message: "ok" },
    })) as { content: Array<{ text: string }> };
    expect(echoRes.content[0]?.text).toBe("echo:ok");

    await expect(
      broker.call({
        mcp: "mock-echo-only",
        tool: "add",
        arguments: { a: 1, b: 2 },
      }),
    ).rejects.toThrow(/blocked by slice\/denylist policy/i);
  });

  it("reports tool counts, raw bytes, estimated tokens, and warnings in audit", async () => {
    await broker.ship({ mcps: ["mock-mono"] });
    const report = await broker.audit({ maxTools: 1, maxBytes: 10 });
    const mono = report.entries.find((e) => e.id === "mock-mono");
    const echoSlice = report.entries.find((e) => e.id === "mock-echo-only");

    expect(mono?.rawToolCount).toBe(2);
    expect(mono?.exposedToolCount).toBe(2);
    expect(mono?.rawBytes).toBeGreaterThan(10);
    expect(mono?.estimatedTokens).toBeGreaterThan(0);
    expect(mono?.warnings.length).toBe(2);

    expect(echoSlice?.rawToolCount).toBe(2);
    expect(echoSlice?.exposedToolCount).toBe(1);
    expect(echoSlice?.warnings.length).toBe(1);
  });
});
