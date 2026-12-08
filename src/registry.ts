import fs from "node:fs/promises";
import { RegistrySchema, type Registry } from "./types.js";

const EMPTY_REGISTRY: Registry = {
  version: 1,
  globalExclude: [],
  mcps: {},
  slices: {},
  bundles: {},
};

/**
 * Load and validate the parked MCP & bundle registry from disk.
 * Returns an empty registry if the file does not exist yet.
 */
export async function loadRegistry(registryPath: string): Promise<Registry> {
  let raw: string;
  try {
    raw = await fs.readFile(registryPath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return {
        ...EMPTY_REGISTRY,
        globalExclude: [],
        mcps: {},
        slices: {},
        bundles: {},
      };
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(raw);
  return RegistrySchema.parse(parsed);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
