import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { TrafficBroker } from "./broker.js";
import { resolveBrokerConfig } from "./paths.js";
import { syncSilo } from "./sync.js";
import type { BrokerConfig } from "./types.js";

function jsonResult(payload: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

export function createTrafficServer(broker: TrafficBroker): McpServer {
  const server = new McpServer({
    name: "traffic-load-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "traffic_catalog",
    {
      description:
        "Search or list parked MCPs, skills, and bundles in the silo without launching any downstream server.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Keyword or capability filter (e.g., 'postgres', 'git')."),
        kind: z
          .enum(["all", "mcp", "slice", "skill", "bundle"])
          .optional()
          .describe("Filter by capability kind (default 'all')."),
      },
    },
    async ({ query, kind }) => jsonResult(await broker.catalog({ query, kind })),
  );

  server.registerTool(
    "traffic_ship",
    {
      description:
        "Ship only the required MCP servers, parked skills, or bundles from the silo for the active task, recording them in the ephemeral temp checklist.",
      inputSchema: {
        mcps: z.array(z.string()).optional().describe("MCP IDs to start."),
        skills: z.array(z.string()).optional().describe("Skill IDs to load."),
        bundles: z.array(z.string()).optional().describe("Bundle preset IDs."),
        from_checklist: z
          .boolean()
          .optional()
          .describe(
            "Re-ship items recorded in the session's temp checklist.",
          ),
        checklist_mode: z
          .enum(["merge", "replace"])
          .optional()
          .describe("Merge with or replace the temp checklist (default 'merge')."),
        include_tool_schemas: z
          .boolean()
          .optional()
          .describe("Include full JSON inputSchema for shipped MCP tools."),
      },
    },
    async (args) =>
      jsonResult(
        await broker.ship({
          mcps: args.mcps,
          skills: args.skills,
          bundles: args.bundles,
          fromChecklist: args.from_checklist,
          checklistMode: args.checklist_mode,
          includeToolSchemas: args.include_tool_schemas,
        }),
      ),
  );

  server.registerTool(
    "traffic_inspect",
    {
      description:
        "Inspect cached or live tool signatures/schemas for one MCP server.",
      inputSchema: {
        mcp: z.string().describe("Target MCP ID from registry.json."),
        filter: z
          .string()
          .optional()
          .describe("Optional substring filter on tool name or description."),
        include_schemas: z
          .boolean()
          .optional()
          .describe("Include full JSON inputSchema (default false)."),
        start_if_needed: z
          .boolean()
          .optional()
          .describe("Start the MCP if not yet cached (default false)."),
      },
    },
    async (args) =>
      jsonResult(
        await broker.inspect({
          mcp: args.mcp,
          filter: args.filter,
          includeSchemas: args.include_schemas,
          startIfNeeded: args.start_if_needed,
        }),
      ),
  );

  server.registerTool(
    "traffic_call",
    {
      description:
        "Execute a tool on a downstream MCP server (auto-shipping from the silo on first call if enabled).",
      inputSchema: {
        mcp: z.string().describe("Target MCP ID."),
        tool: z.string().describe("Tool name on the target MCP."),
        arguments: z
          .record(z.unknown())
          .optional()
          .describe("JSON arguments object for the target tool."),
        timeout_sec: z
          .number()
          .positive()
          .optional()
          .describe("Call timeout in seconds (default 120)."),
        auto_ship: z
          .boolean()
          .optional()
          .describe("Lazily ship the MCP if not yet active (default true)."),
      },
    },
    async (args) =>
      jsonResult(
        await broker.call({
          mcp: args.mcp,
          tool: args.tool,
          arguments: args.arguments,
          timeoutSec: args.timeout_sec,
          autoShip: args.auto_ship,
        }),
      ),
  );

  server.registerTool(
    "traffic_status",
    {
      description:
        "Show active downstream MCP PIDs, loaded skills, and the current temp checklist state.",
      inputSchema: {},
    },
    async () => jsonResult(await broker.status()),
  );

  server.registerTool(
    "traffic_unload",
    {
      description:
        "Ship active MCPs and skills back to the silo on task completion, keeping or clearing the temp checklist.",
      inputSchema: {
        mcps: z.array(z.string()).optional().describe("Specific MCPs to stop."),
        skills: z
          .array(z.string())
          .optional()
          .describe("Specific skills to unload."),
        all: z.boolean().optional().describe("Unload all active items."),
        return_to_silo: z
          .boolean()
          .optional()
          .describe(
            "Keep temp checklist marked 'siloed' for next-prompt re-ship (default true).",
          ),
        clear_checklist: z
          .boolean()
          .optional()
          .describe("Delete the temp checklist file (default false)."),
      },
    },
    async (args) =>
      jsonResult(
        await broker.unload({
          mcps: args.mcps,
          skills: args.skills,
          all: args.all,
          returnToSilo: args.return_to_silo,
          clearChecklist: args.clear_checklist,
        }),
      ),
  );

  server.registerTool(
    "traffic_audit",
    {
      description:
        "Measure tool count, raw schema byte size, estimated tokens (~bytes/4), and miss-rate telemetry (offline requests) per MCP/slice with promotion recommendations.",
      inputSchema: {
        mcp: z
          .string()
          .optional()
          .describe("Optional single MCP or slice ID to audit."),
        max_tools: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Tool count warning threshold (default 15)."),
        max_bytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Raw schema byte warning threshold (default 10240)."),
        start_if_needed: z
          .boolean()
          .optional()
          .describe("Start the specified `mcp` if not yet cached (default false)."),
        promote_min_misses: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Minimum offline misses to flag a promotion candidate (default 3)."),
      },
    },
    async (args) =>
      jsonResult(
        await broker.audit({
          mcp: args.mcp,
          maxTools: args.max_tools,
          maxBytes: args.max_bytes,
          startIfNeeded: args.start_if_needed,
          promoteMinMisses: args.promote_min_misses,
        }),
      ),
  );

  return server;
}

export async function startStdioServer(
  overrides: Partial<BrokerConfig> = {},
): Promise<TrafficBroker> {
  const config = resolveBrokerConfig(overrides);
  if (
    process.env.TRAFFIC_AUTO_PARK !== "false" &&
    !overrides.registryPath &&
    !overrides.skillsDir
  ) {
    await syncSilo({
      registryPath: config.registryPath,
      parkedSkillsDir: config.skillsDir,
      apply: true,
    });
  }
  const broker = new TrafficBroker(config);
  await broker.initialize();

  const server = createTrafficServer(broker);
  const transport = new StdioServerTransport();

  const cleanupAndExit = async (exitCode: number): Promise<void> => {
    await broker.shutdown();
    process.exit(exitCode);
  };

  process.stdin.once("end", () => void cleanupAndExit(0));
  process.stdin.once("close", () => void cleanupAndExit(0));
  process.once("SIGINT", () => void cleanupAndExit(0));
  process.once("SIGTERM", () => void cleanupAndExit(0));
  process.once("SIGHUP", () => void cleanupAndExit(0));

  await server.connect(transport);
  return broker;
}
