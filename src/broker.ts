import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  deleteSessionDir,
  readChecklist,
  sweepStaleRuntimeDirs,
  writeChecklist,
} from "./checklist.js";
import { expandHome } from "./paths.js";
import { reapPid } from "./process-reaper.js";
import { loadRegistry } from "./registry.js";
import { indexParkedSkills, loadSkillPayload } from "./skills.js";
import {
  filterToolsByPolicy,
  isToolAllowed,
  resolveMcpSlice,
  type ToolSlicePolicy,
} from "./slicing.js";
import {
  loadTelemetry,
  recordHit,
  recordMiss,
  saveTelemetry,
  summarizeTelemetry,
  type TelemetryStore,
} from "./telemetry.js";
import type {
  BrokerConfig,
  CachedToolInfo,
  ChecklistFile,
  LoadedSkill,
  McpEntry,
  Registry,
  SkillMetadata,
} from "./types.js";

interface ActiveMcpSession {
  id: string;
  transportType: McpEntry["transport"];
  client: Client;
  closeTransport: () => Promise<void>;
  pid: number | null;
  tools: CachedToolInfo[];
  startedAt: number;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface CatalogItem {
  id: string;
  kind: "mcp" | "slice" | "skill" | "bundle";
  summary: string;
  tags: string[];
  loaded: boolean;
}

export interface AuditRequest {
  mcp?: string | undefined;
  maxTools?: number | undefined;
  maxBytes?: number | undefined;
  startIfNeeded?: boolean | undefined;
  promoteMinMisses?: number | undefined;
}

export interface AuditEntry {
  id: string;
  targetMcpId: string;
  rawToolCount: number;
  exposedToolCount: number;
  rawBytes: number;
  estimatedTokens: number;
  warnings: string[];
}

export interface ShipRequest {
  mcps?: string[] | undefined;
  skills?: string[] | undefined;
  bundles?: string[] | undefined;
  fromChecklist?: boolean | undefined;
  checklistMode?: "merge" | "replace" | undefined;
  includeToolSchemas?: boolean | undefined;
}

export interface ShipResult {
  shippedMcps: Array<{
    id: string;
    tools: CachedToolInfo[];
  }>;
  shippedSkills: LoadedSkill[];
  errors: Record<string, string>;
  checklistPath: string;
}

export interface InspectRequest {
  mcp: string;
  filter?: string | undefined;
  includeSchemas?: boolean | undefined;
  startIfNeeded?: boolean | undefined;
}

export interface CallRequest {
  mcp: string;
  tool: string;
  arguments?: Record<string, unknown> | undefined;
  timeoutSec?: number | undefined;
  autoShip?: boolean | undefined;
}

export interface UnloadRequest {
  mcps?: string[] | undefined;
  skills?: string[] | undefined;
  all?: boolean | undefined;
  returnToSilo?: boolean | undefined;
  clearChecklist?: boolean | undefined;
}

/**
 * Core traffic controller managing the offline silo (registry + parked skills),
 * ephemeral task-scoped downstream MCP sessions, and temp checklist state.
 */
export class TrafficBroker {
  private readonly config: BrokerConfig;
  private registry: Registry = {
    version: 1,
    globalExclude: [],
    mcps: {},
    slices: {},
    bundles: {},
  };
  private skillIndex = new Map<string, SkillMetadata>();
  private readonly activeMcps = new Map<string, ActiveMcpSession>();
  private readonly activeSkills = new Map<string, LoadedSkill>();
  private readonly cachedTools = new Map<string, CachedToolInfo[]>();
  private telemetry: TelemetryStore = { version: 1, targets: {} };
  private readonly telemetryPath: string;
  private shuttingDown = false;

  constructor(config: BrokerConfig) {
    this.config = config;
    this.telemetryPath = path.join(
      path.dirname(config.registryPath),
      "telemetry.json",
    );
  }

  /** Load offline catalog metadata and sweep crashed prior runtime dirs. */
  async initialize(): Promise<void> {
    await sweepStaleRuntimeDirs(this.config.runtimeDir, this.config.sessionId);
    this.telemetry = await loadTelemetry(this.telemetryPath);
    await this.refreshCatalog();
  }

  async refreshCatalog(): Promise<void> {
    this.registry = await loadRegistry(this.config.registryPath);
    this.skillIndex = await indexParkedSkills(this.config.skillsDir);
  }

  async catalog(options: {
    query?: string | undefined;
    kind?: "all" | "mcp" | "slice" | "skill" | "bundle" | undefined;
  }): Promise<CatalogItem[]> {
    await this.refreshCatalog();
    const filter = (options.query ?? "").trim().toLowerCase();
    const kind = options.kind ?? "all";
    const items: CatalogItem[] = [];

    if (kind === "all" || kind === "mcp") {
      for (const [id, entry] of Object.entries(this.registry.mcps)) {
        if (matchesFilter(filter, id, entry.summary, entry.tags)) {
          items.push({
            id,
            kind: "mcp",
            summary: entry.summary,
            tags: entry.tags,
            loaded: this.activeMcps.has(id),
          });
        }
      }
    }

    if (kind === "all" || kind === "slice") {
      for (const [id, slice] of Object.entries(this.registry.slices)) {
        if (matchesFilter(filter, id, slice.summary, slice.tags)) {
          items.push({
            id,
            kind: "slice",
            summary: slice.summary || `Slice of ${slice.target}`,
            tags: slice.tags,
            loaded: this.activeMcps.has(slice.target),
          });
        }
      }
    }

    if (kind === "all" || kind === "skill") {
      for (const [id, meta] of this.skillIndex.entries()) {
        if (matchesFilter(filter, id, meta.description, meta.tags)) {
          items.push({
            id,
            kind: "skill",
            summary: meta.description,
            tags: meta.tags,
            loaded: this.activeSkills.has(id),
          });
        }
      }
    }

    if (kind === "all" || kind === "bundle") {
      for (const [id, bundle] of Object.entries(this.registry.bundles)) {
        const tags = [...bundle.mcps, ...bundle.skills];
        if (matchesFilter(filter, id, bundle.description, tags)) {
          items.push({
            id,
            kind: "bundle",
            summary: bundle.description,
            tags,
            loaded: false,
          });
        }
      }
    }

    return items;
  }

  async ship(request: ShipRequest): Promise<ShipResult> {
    await this.refreshCatalog();
    const resolved = await this.resolveTargets(request);
    const errors: Record<string, string> = {};

    const policies = new Map<string, ToolSlicePolicy>();
    const physicalTargets = new Set<string>();
    for (const id of resolved.mcps) {
      const policy = resolveMcpSlice(this.registry, id);
      if (!policy) {
        errors[id] = `Unknown MCP server or slice in registry: ${id}`;
        continue;
      }
      policies.set(id, policy);
      physicalTargets.add(policy.targetMcpId);
    }

    const physicalList = Array.from(physicalTargets);
    const mcpResults = await Promise.allSettled(
      physicalList.map((targetId) => this.ensureMcpStarted(targetId)),
    );

    const physicalSessions = new Map<string, ActiveMcpSession>();
    const physicalErrors = new Map<string, string>();
    for (let i = 0; i < physicalList.length; i++) {
      const targetId = physicalList[i];
      const outcome = mcpResults[i];
      if (!targetId || !outcome) {
        continue;
      }
      if (outcome.status === "fulfilled") {
        physicalSessions.set(targetId, outcome.value);
      } else {
        physicalErrors.set(
          targetId,
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
      }
    }

    const shippedMcps: ShipResult["shippedMcps"] = [];
    for (const [requestedId, policy] of policies.entries()) {
      const session = physicalSessions.get(policy.targetMcpId);
      if (session) {
        const slicedTools = filterToolsByPolicy(session.tools, policy);
        const tools = formatTools(
          slicedTools,
          request.includeToolSchemas ?? false,
        );
        shippedMcps.push({ id: requestedId, tools });
      } else {
        errors[requestedId] =
          physicalErrors.get(policy.targetMcpId) ?? "Failed to start MCP";
      }
    }

    const shippedSkills: LoadedSkill[] = [];
    for (const skillId of resolved.skills) {
      const meta = this.skillIndex.get(skillId);
      if (!meta) {
        errors[`skill:${skillId}`] = `Unknown parked skill: ${skillId}`;
        continue;
      }
      const payload = await loadSkillPayload(meta);
      this.activeSkills.set(skillId, payload);
      shippedSkills.push(payload);
    }

    const checklistPath = await this.persistChecklist(
      "active",
      resolved,
      request.checklistMode ?? "merge",
    );

    return { shippedMcps, shippedSkills, errors, checklistPath };
  }

  async inspect(request: InspectRequest): Promise<{
    mcp: string;
    active: boolean;
    tools: CachedToolInfo[];
  }> {
    await this.refreshCatalog();
    const policy = resolveMcpSlice(this.registry, request.mcp);
    if (!policy) {
      throw new Error(`Unknown MCP server or slice in registry: ${request.mcp}`);
    }

    let tools =
      this.activeMcps.get(policy.targetMcpId)?.tools ??
      this.cachedTools.get(policy.targetMcpId);

    if (!tools) {
      recordMiss(this.telemetry, request.mcp, "mcp", "inspect_uncached");
      await saveTelemetry(this.telemetryPath, this.telemetry);
      if (request.startIfNeeded) {
        const session = await this.ensureMcpStarted(policy.targetMcpId);
        tools = session.tools;
      }
    } else {
      recordHit(this.telemetry, request.mcp, "mcp");
      await saveTelemetry(this.telemetryPath, this.telemetry);
    }

    if (!tools) {
      return { mcp: request.mcp, active: false, tools: [] };
    }

    const sliced = filterToolsByPolicy(tools, policy);
    const filter = (request.filter ?? "").trim().toLowerCase();
    const filtered = sliced.filter(
      (tool) =>
        !filter ||
        tool.name.toLowerCase().includes(filter) ||
        (tool.description ?? "").toLowerCase().includes(filter),
    );

    return {
      mcp: request.mcp,
      active: this.activeMcps.has(policy.targetMcpId),
      tools: formatTools(filtered, request.includeSchemas ?? false),
    };
  }

  async call(request: CallRequest): Promise<unknown> {
    await this.refreshCatalog();
    const policy = resolveMcpSlice(this.registry, request.mcp);
    if (!policy) {
      throw new Error(`Unknown MCP server or slice in registry: ${request.mcp}`);
    }
    if (!isToolAllowed(request.tool, policy)) {
      throw new Error(
        `Tool "${request.tool}" is blocked by slice/denylist policy for "${request.mcp}".`,
      );
    }

    let session = this.activeMcps.get(policy.targetMcpId);
    if (!session) {
      if (request.autoShip === false) {
        recordMiss(
          this.telemetry,
          request.mcp,
          "mcp",
          "call_unshipped_blocked",
        );
        await saveTelemetry(this.telemetryPath, this.telemetry);
        throw new Error(
          `MCP "${request.mcp}" is in the silo. Call traffic_ship first.`,
        );
      }
      recordMiss(this.telemetry, request.mcp, "mcp", "call_unshipped_autoship");
      await saveTelemetry(this.telemetryPath, this.telemetry);
      session = await this.ensureMcpStarted(policy.targetMcpId);
      await this.persistChecklist(
        "active",
        { mcps: [request.mcp], skills: [], bundles: [] },
        "merge",
      );
    } else {
      recordHit(this.telemetry, request.mcp, "mcp");
      await saveTelemetry(this.telemetryPath, this.telemetry);
    }

    this.touchSession(session);
    const timeoutMs = (request.timeoutSec ?? 120) * 1000;
    const result = await session.client.callTool(
      {
        name: request.tool,
        arguments: request.arguments ?? {},
      },
      undefined,
      { timeout: timeoutMs },
    );
    this.touchSession(session);
    return result;
  }

  async audit(request: AuditRequest = {}): Promise<{
    thresholds: { maxTools: number; maxBytes: number };
    entries: AuditEntry[];
    uninspected: string[];
    telemetry: ReturnType<typeof summarizeTelemetry>;
  }> {
    await this.refreshCatalog();
    const maxTools = request.maxTools ?? 15;
    const maxBytes = request.maxBytes ?? 10240;

    const targetIds = request.mcp
      ? [request.mcp]
      : [
          ...Object.keys(this.registry.mcps),
          ...Object.keys(this.registry.slices),
        ];

    const entries: AuditEntry[] = [];
    const uninspected: string[] = [];

    for (const id of targetIds) {
      const policy = resolveMcpSlice(this.registry, id);
      if (!policy) {
        continue;
      }

      let tools =
        this.activeMcps.get(policy.targetMcpId)?.tools ??
        this.cachedTools.get(policy.targetMcpId);

      if (!tools && request.mcp && request.startIfNeeded) {
        const session = await this.ensureMcpStarted(policy.targetMcpId);
        tools = session.tools;
      }

      if (!tools) {
        uninspected.push(id);
        continue;
      }

      const exposed = filterToolsByPolicy(tools, policy);
      const rawBytes = Buffer.byteLength(JSON.stringify(exposed), "utf8");
      const estimatedTokens = Math.ceil(rawBytes / 4);
      const warnings: string[] = [];

      if (exposed.length > maxTools) {
        warnings.push(
          `Tool count (${exposed.length}) exceeds ${maxTools}; consider slicing into virtual profiles.`,
        );
      }
      if (rawBytes > maxBytes) {
        warnings.push(
          `Schema size (${rawBytes} B) exceeds ${maxBytes} B; consider slicing or keeping include_tool_schemas=false.`,
        );
      }

      entries.push({
        id,
        targetMcpId: policy.targetMcpId,
        rawToolCount: tools.length,
        exposedToolCount: exposed.length,
        rawBytes,
        estimatedTokens,
        warnings,
      });
    }

    return {
      thresholds: { maxTools, maxBytes },
      entries,
      uninspected,
      telemetry: summarizeTelemetry(
        this.telemetry,
        request.promoteMinMisses ?? 3,
      ),
    };
  }

  async status(): Promise<{
    sessionId: string;
    brokerPid: number;
    activeMcps: Array<{
      id: string;
      transport: McpEntry["transport"];
      pid: number | null;
      toolCount: number;
      uptimeSec: number;
      idleSec: number;
    }>;
    activeSkills: string[];
    checklist: ChecklistFile | null;
  }> {
    const now = Date.now();
    const activeMcps = Array.from(this.activeMcps.values()).map((session) => ({
      id: session.id,
      transport: session.transportType,
      pid: session.pid,
      toolCount: session.tools.length,
      uptimeSec: Math.floor((now - session.startedAt) / 1000),
      idleSec: Math.floor((now - session.lastUsedAt) / 1000),
    }));

    const checklist = await readChecklist(
      this.config.runtimeDir,
      this.config.sessionId,
    );

    return {
      sessionId: this.config.sessionId,
      brokerPid: process.pid,
      activeMcps,
      activeSkills: Array.from(this.activeSkills.keys()),
      checklist,
    };
  }

  async unload(request: UnloadRequest): Promise<{
    unloadedMcps: string[];
    unloadedSkills: string[];
    checklistState: "siloed" | "cleared";
  }> {
    const targetMcps = request.all
      ? Array.from(this.activeMcps.keys())
      : (request.mcps ?? []);
    const targetSkills = request.all
      ? Array.from(this.activeSkills.keys())
      : (request.skills ?? []);

    const unloadedMcps: string[] = [];
    for (const mcpId of targetMcps) {
      if (await this.stopMcpSession(mcpId)) {
        unloadedMcps.push(mcpId);
      }
    }

    const unloadedSkills: string[] = [];
    for (const skillId of targetSkills) {
      if (this.activeSkills.delete(skillId)) {
        unloadedSkills.push(skillId);
      }
    }

    const shouldClear =
      request.clearChecklist === true || request.returnToSilo === false;
    if (shouldClear) {
      await deleteSessionDir(this.config.runtimeDir, this.config.sessionId);
      return { unloadedMcps, unloadedSkills, checklistState: "cleared" };
    }

    const existing = await readChecklist(
      this.config.runtimeDir,
      this.config.sessionId,
    );
    if (existing) {
      await writeChecklist(this.config.runtimeDir, {
        ...existing,
        taskState: this.activeMcps.size === 0 ? "siloed" : "active",
        lastUpdatedAt: new Date().toISOString(),
      });
    }

    return { unloadedMcps, unloadedSkills, checklistState: "siloed" };
  }

  /** Tear down all child MCPs and delete the ephemeral session checklist. */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    const mcpIds = Array.from(this.activeMcps.keys());
    await Promise.allSettled(mcpIds.map((id) => this.stopMcpSession(id)));
    this.activeSkills.clear();
    await deleteSessionDir(this.config.runtimeDir, this.config.sessionId);
  }

  private async resolveTargets(request: ShipRequest): Promise<{
    mcps: string[];
    skills: string[];
    bundles: string[];
  }> {
    const mcpSet = new Set<string>(request.mcps ?? []);
    const skillSet = new Set<string>(request.skills ?? []);
    const bundleList = [...(request.bundles ?? [])];

    if (request.fromChecklist) {
      const existing = await readChecklist(
        this.config.runtimeDir,
        this.config.sessionId,
      );
      if (existing) {
        for (const id of existing.checkedItems.mcps) mcpSet.add(id);
        for (const id of existing.checkedItems.skills) skillSet.add(id);
        for (const id of existing.checkedItems.bundles) bundleList.push(id);
      }
    }

    for (const bundleId of bundleList) {
      const bundle = this.registry.bundles[bundleId];
      if (!bundle) {
        continue;
      }
      for (const id of bundle.mcps) mcpSet.add(id);
      for (const id of bundle.skills) skillSet.add(id);
    }

    return {
      mcps: Array.from(mcpSet),
      skills: Array.from(skillSet),
      bundles: Array.from(new Set(bundleList)),
    };
  }

  private async ensureMcpStarted(mcpId: string): Promise<ActiveMcpSession> {
    const existing = this.activeMcps.get(mcpId);
    if (existing) {
      this.touchSession(existing);
      return existing;
    }

    const entry = this.registry.mcps[mcpId];
    if (!entry) {
      throw new Error(`Unknown MCP server in registry: ${mcpId}`);
    }

    const client = new Client(
      { name: `traffic-load-broker/${mcpId}`, version: "0.1.0" },
      { capabilities: {} },
    );

    const connection = await connectTransport(client, entry);
    try {
      const listResult = await client.listTools();
      const tools: CachedToolInfo[] = listResult.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
      this.cachedTools.set(mcpId, tools);

      const now = Date.now();
      const session: ActiveMcpSession = {
        id: mcpId,
        transportType: entry.transport,
        client,
        closeTransport: connection.close,
        pid: connection.pid,
        tools,
        startedAt: now,
        lastUsedAt: now,
        idleTimer: null,
      };
      this.activeMcps.set(mcpId, session);
      this.touchSession(session);
      return session;
    } catch (error) {
      await connection.close().catch(() => undefined);
      await reapPid(connection.pid, this.config.graceKillMs);
      throw error;
    }
  }

  private touchSession(session: ActiveMcpSession): void {
    session.lastUsedAt = Date.now();
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
    }
    const timer = setTimeout(() => {
      void this.unload({ mcps: [session.id], returnToSilo: true });
    }, this.config.idleTtlSec * 1000);
    timer.unref();
    session.idleTimer = timer;
  }

  private async stopMcpSession(mcpId: string): Promise<boolean> {
    const session = this.activeMcps.get(mcpId);
    if (!session) {
      return false;
    }
    this.activeMcps.delete(mcpId);
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    await session.closeTransport().catch(() => undefined);
    await reapPid(session.pid, this.config.graceKillMs);
    return true;
  }

  private async persistChecklist(
    taskState: "active" | "siloed",
    items: { mcps: string[]; skills: string[]; bundles: string[] },
    mode: "merge" | "replace",
  ): Promise<string> {
    const existing =
      mode === "merge"
        ? await readChecklist(this.config.runtimeDir, this.config.sessionId)
        : null;

    const mergedMcps = new Set([
      ...(existing?.checkedItems.mcps ?? []),
      ...items.mcps,
    ]);
    const mergedSkills = new Set([
      ...(existing?.checkedItems.skills ?? []),
      ...items.skills,
    ]);
    const mergedBundles = new Set([
      ...(existing?.checkedItems.bundles ?? []),
      ...items.bundles,
    ]);

    return writeChecklist(this.config.runtimeDir, {
      sessionId: this.config.sessionId,
      brokerPid: process.pid,
      taskState,
      lastUpdatedAt: new Date().toISOString(),
      checkedItems: {
        mcps: Array.from(mergedMcps),
        skills: Array.from(mergedSkills),
        bundles: Array.from(mergedBundles),
      },
    });
  }
}

async function connectTransport(
  client: Client,
  entry: McpEntry,
): Promise<{ pid: number | null; close: () => Promise<void> }> {
  if (entry.transport === "stdio") {
    const env = buildChildEnv(entry.env, entry.envRefs);
    const transport = new StdioClientTransport({
      command: entry.command,
      args: entry.args,
      env,
      ...(entry.cwd ? { cwd: expandHome(entry.cwd) } : {}),
      stderr: "pipe",
    });
    await client.connect(transport);
    return {
      pid: transport.pid,
      close: () => transport.close(),
    };
  }

  const transport = new StreamableHTTPClientTransport(
    new URL(entry.url),
    entry.headers ? { requestInit: { headers: entry.headers } } : undefined,
  );
  await client.connect(transport);
  return {
    pid: null,
    close: () => transport.close(),
  };
}

function buildChildEnv(
  explicitEnv: Record<string, string> | undefined,
  envRefs: string[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) {
      result[key] = val;
    }
  }
  for (const ref of envRefs) {
    const val = process.env[ref];
    if (val !== undefined) {
      result[ref] = val;
    }
  }
  if (explicitEnv) {
    Object.assign(result, explicitEnv);
  }
  return result;
}

function matchesFilter(
  filter: string,
  id: string,
  summary: string,
  tags: string[],
): boolean {
  if (!filter) {
    return true;
  }
  return (
    id.toLowerCase().includes(filter) ||
    summary.toLowerCase().includes(filter) ||
    tags.some((tag) => tag.toLowerCase().includes(filter))
  );
}

function formatTools(
  tools: CachedToolInfo[],
  includeSchemas: boolean,
): CachedToolInfo[] {
  if (includeSchemas) {
    return tools;
  }
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
  }));
}
