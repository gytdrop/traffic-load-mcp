#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface LegacyMcpConfig {
  mcpServers?: Record<
    string,
    {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      serverUrl?: string;
    }
  >;
}

/**
 * Convert an existing `mcp_config.json` into a parked `registry.json` +
 * single-broker `mcp_config.json`. Defaults to dry-run unless `--apply` is passed.
 */
export async function runInit(argv: string[]): Promise<void> {
  const apply = argv.includes("--apply");
  const configDir = path.join(os.homedir(), ".gemini", "config");
  const mcpConfigPath = path.join(configDir, "mcp_config.json");
  const trafficDir = path.join(os.homedir(), ".gemini", "traffic-load");
  const registryPath = path.join(trafficDir, "registry.json");
  const skillsDir = path.join(trafficDir, "skills");

  const brokerEntry = resolveBrokerEntryPath();
  const legacy = await readLegacyConfig(mcpConfigPath);
  const mcps: Record<string, unknown> = {};

  for (const [name, server] of Object.entries(legacy.mcpServers ?? {})) {
    if (name === "traffic-load-mcp") {
      continue;
    }
    if (server.command) {
      mcps[name] = {
        transport: "stdio",
        command: server.command,
        args: server.args ?? [],
        ...(server.env ? { env: server.env } : {}),
        tags: [],
        summary: `Migrated from mcp_config.json (${name})`,
      };
    } else if (server.url ?? server.serverUrl) {
      mcps[name] = {
        transport: "streamable-http",
        url: server.url ?? server.serverUrl,
        tags: [],
        summary: `Migrated from mcp_config.json (${name})`,
      };
    }
  }

  const nextRegistry = { version: 1, mcps, bundles: {} };
  const nextMcpConfig = {
    mcpServers: {
      "traffic-load-mcp": {
        command: "node",
        args: [brokerEntry],
        env: {
          TRAFFIC_REGISTRY: registryPath,
          TRAFFIC_SKILLS_DIR: skillsDir,
          TRAFFIC_IDLE_TTL_SEC: "60",
        },
      },
    },
  };

  if (!apply) {
    process.stdout.write(
      `[dry-run] Would migrate ${Object.keys(mcps).length} MCP(s) to ${registryPath}\n`,
    );
    process.stdout.write(
      `[dry-run] Would back up ${mcpConfigPath} and write single-MCP config.\n`,
    );
    process.stdout.write("Re-run with --apply to write files.\n");
    return;
  }

  await fs.mkdir(trafficDir, { recursive: true });
  await fs.mkdir(skillsDir, { recursive: true });
  await fs.writeFile(
    registryPath,
    JSON.stringify(nextRegistry, null, 2),
    "utf8",
  );

  const backupPath = `${mcpConfigPath}.bak.${Date.now()}`;
  try {
    await fs.copyFile(mcpConfigPath, backupPath);
    process.stdout.write(`Backed up existing config to ${backupPath}\n`);
  } catch {
    // No prior mcp_config.json to back up
  }

  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    mcpConfigPath,
    JSON.stringify(nextMcpConfig, null, 2),
    "utf8",
  );
  process.stdout.write(
    `Wrote ${registryPath} (${Object.keys(mcps).length} MCPs) and updated ${mcpConfigPath}.\n`,
  );
}

function resolveBrokerEntryPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "index.js");
}

async function readLegacyConfig(filePath: string): Promise<LegacyMcpConfig> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as LegacyMcpConfig;
    }
    return {};
  } catch {
    return {};
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runInit(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`traffic-load init failed: ${message}\n`);
    process.exit(1);
  });
}
