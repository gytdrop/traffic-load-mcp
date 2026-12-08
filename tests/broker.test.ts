import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrafficBroker } from "../src/broker.js";
import { getChecklistPath, readChecklist } from "../src/checklist.js";
import { isProcessAlive } from "../src/process-reaper.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MCP_PATH = path.resolve(HERE, "fixtures", "mock-mcp.mjs");

describe("TrafficBroker end-to-end lifecycle", () => {
  let tempRoot: string;
  let registryPath: string;
  let skillsDir: string;
  let runtimeDir: string;
  let broker: TrafficBroker;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "traffic-load-test-"));
    registryPath = path.join(tempRoot, "registry.json");
    skillsDir = path.join(tempRoot, "skills");
    runtimeDir = path.join(tempRoot, "runtime");

    await fs.mkdir(path.join(skillsDir, "demo-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "demo-skill", "SKILL.md"),
      [
        "---",
        "name: demo-skill",
        "description: Demo parked skill for testing.",
        "tags: [demo, test]",
        "---",
        "# Demo Skill",
        "Use `./scripts/run.sh` for demo.",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      registryPath,
      JSON.stringify(
        {
          version: 1,
          mcps: {
            "mock-ok": {
              transport: "stdio",
              command: process.execPath,
              args: [MOCK_MCP_PATH],
              tags: ["echo", "math"],
              summary: "Healthy mock MCP server",
            },
            "mock-broken": {
              transport: "stdio",
              command: "/nonexistent/binary/that/does/not/exist",
              args: [],
              tags: ["broken"],
              summary: "Intentionally failing MCP",
            },
          },
          bundles: {
            "demo-pack": {
              description: "Demo MCP + skill bundle",
              mcps: ["mock-ok"],
              skills: ["demo-skill"],
            },
          },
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
      sessionId: "test-session",
      idleTtlSec: 60,
      graceKillMs: 500,
    });
    await broker.initialize();
  });

  afterEach(async () => {
    await broker.shutdown();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("starts with zero active MCPs and lists catalog offline", async () => {
    const initialStatus = await broker.status();
    expect(initialStatus.activeMcps).toEqual([]);
    expect(initialStatus.activeSkills).toEqual([]);

    const items = await broker.catalog({});
    expect(items.map((i) => i.id)).toEqual([
      "mock-ok",
      "mock-broken",
      "demo-skill",
      "demo-pack",
    ]);
    expect(items.every((i) => i.loaded === false)).toBe(true);
  });

  it("ships MCP + skill, writes active checklist, and executes calls", async () => {
    const shipped = await broker.ship({ bundles: ["demo-pack"] });
    expect(Object.keys(shipped.errors)).toEqual([]);
    expect(shipped.shippedMcps.map((m) => m.id)).toEqual(["mock-ok"]);
    expect(shipped.shippedMcps[0]?.tools.map((t) => t.name)).toEqual([
      "echo",
      "add",
    ]);
    expect(shipped.shippedSkills[0]?.baseDir).toBe(
      path.join(skillsDir, "demo-skill"),
    );

    const checklist = await readChecklist(runtimeDir, "test-session");
    expect(checklist?.taskState).toBe("active");
    expect(checklist?.checkedItems.mcps).toEqual(["mock-ok"]);
    expect(checklist?.checkedItems.skills).toEqual(["demo-skill"]);

    const callResult = (await broker.call({
      mcp: "mock-ok",
      tool: "echo",
      arguments: { message: "hello" },
    })) as { content: Array<{ text: string }> };
    expect(callResult.content[0]?.text).toBe("echo:hello");
  });

  it("returns MCPs to silo on unload while preserving checklist, then re-ships from checklist", async () => {
    await broker.ship({ mcps: ["mock-ok"], skills: ["demo-skill"] });
    const activeStatus = await broker.status();
    const spawnedPid = activeStatus.activeMcps[0]?.pid ?? null;
    expect(spawnedPid).not.toBeNull();
    expect(isProcessAlive(spawnedPid!)).toBe(true);

    const unloaded = await broker.unload({ all: true, returnToSilo: true });
    expect(unloaded.unloadedMcps).toEqual(["mock-ok"]);
    expect(unloaded.checklistState).toBe("siloed");
    expect(isProcessAlive(spawnedPid!)).toBe(false);

    const siloedChecklist = await readChecklist(runtimeDir, "test-session");
    expect(siloedChecklist?.taskState).toBe("siloed");

    const reshipped = await broker.ship({ fromChecklist: true });
    expect(reshipped.shippedMcps.map((m) => m.id)).toEqual(["mock-ok"]);
    expect(reshipped.shippedSkills.map((s) => s.name)).toEqual(["demo-skill"]);
  });

  it("isolates failing MCPs during parallel ship without crashing healthy ones", async () => {
    const shipped = await broker.ship({ mcps: ["mock-ok", "mock-broken"] });
    expect(shipped.shippedMcps.map((m) => m.id)).toEqual(["mock-ok"]);
    expect(shipped.errors["mock-broken"]).toBeDefined();
  });

  it("reaps child PIDs and deletes temp checklist on shutdown", async () => {
    await broker.ship({ mcps: ["mock-ok"] });
    const status = await broker.status();
    const pid = status.activeMcps[0]?.pid ?? null;
    expect(pid).not.toBeNull();

    await broker.shutdown();
    expect(isProcessAlive(pid!)).toBe(false);

    const checklistPath = getChecklistPath(runtimeDir, "test-session");
    await expect(fs.access(checklistPath)).rejects.toThrow();
  });

  it("sweeps stale dead-PID runtime directories on initialize", async () => {
    const staleDir = path.join(runtimeDir, "stale-session");
    await fs.mkdir(staleDir, { recursive: true });
    await fs.writeFile(
      path.join(staleDir, "checklist.json"),
      JSON.stringify({
        sessionId: "stale-session",
        brokerPid: 99999999,
        taskState: "siloed",
        lastUpdatedAt: new Date().toISOString(),
        checkedItems: { mcps: ["mock-ok"], skills: [], bundles: [] },
      }),
      "utf8",
    );

    const freshBroker = new TrafficBroker({
      registryPath,
      skillsDir,
      runtimeDir,
      sessionId: "fresh-session",
      idleTtlSec: 60,
      graceKillMs: 500,
    });
    await freshBroker.initialize();

    await expect(fs.access(staleDir)).rejects.toThrow();
    await freshBroker.shutdown();
  });
});
