import { z } from "zod";

export const StdioMcpEntrySchema = z.object({
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  envRefs: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  tags: z.array(z.string()).default([]),
  summary: z.string().default(""),
});

export const HttpMcpEntrySchema = z.object({
  transport: z.literal("streamable-http"),
  url: z.string().url(),
  headers: z.record(z.string()).optional(),
  tags: z.array(z.string()).default([]),
  summary: z.string().default(""),
});

export const McpEntrySchema = z.discriminatedUnion("transport", [
  StdioMcpEntrySchema,
  HttpMcpEntrySchema,
]);

export const BundleEntrySchema = z.object({
  description: z.string().default(""),
  mcps: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
});

export const RegistrySchema = z.object({
  version: z.number().int().positive().default(1),
  mcps: z.record(McpEntrySchema).default({}),
  bundles: z.record(BundleEntrySchema).default({}),
});

export type StdioMcpEntry = z.infer<typeof StdioMcpEntrySchema>;
export type HttpMcpEntry = z.infer<typeof HttpMcpEntrySchema>;
export type McpEntry = z.infer<typeof McpEntrySchema>;
export type BundleEntry = z.infer<typeof BundleEntrySchema>;
export type Registry = z.infer<typeof RegistrySchema>;

export interface SkillMetadata {
  name: string;
  description: string;
  tags: string[];
  dirPath: string;
  skillFilePath: string;
}

export interface LoadedSkill {
  name: string;
  description: string;
  baseDir: string;
  content: string;
}

export interface CachedToolInfo {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export type TaskState = "active" | "siloed";

export interface ChecklistFile {
  sessionId: string;
  brokerPid: number;
  taskState: TaskState;
  lastUpdatedAt: string;
  checkedItems: {
    mcps: string[];
    skills: string[];
    bundles: string[];
  };
  lastTaskSummary?: string | undefined;
}

export interface BrokerConfig {
  registryPath: string;
  skillsDir: string;
  runtimeDir: string;
  sessionId: string;
  idleTtlSec: number;
  graceKillMs: number;
}
