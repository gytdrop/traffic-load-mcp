import type { CachedToolInfo, Registry } from "./types.js";

export interface ToolSlicePolicy {
  targetMcpId: string;
  include: string[];
  exclude: string[];
}

/**
 * Resolve either a direct MCP ID or a virtual slice ID from `registry.slices`
 * into the underlying physical MCP ID and merged allow/deny glob policy.
 */
export function resolveMcpSlice(
  registry: Registry,
  id: string,
): ToolSlicePolicy | null {
  const slice = registry.slices[id];
  if (slice) {
    const base = registry.mcps[slice.target];
    if (!base) {
      return null;
    }
    return {
      targetMcpId: slice.target,
      include: slice.include.length > 0 ? slice.include : base.include,
      exclude: [
        ...registry.globalExclude,
        ...base.exclude,
        ...slice.exclude,
      ],
    };
  }

  const direct = registry.mcps[id];
  if (!direct) {
    return null;
  }

  return {
    targetMcpId: id,
    include: direct.include,
    exclude: [...registry.globalExclude, ...direct.exclude],
  };
}

export function isToolAllowed(
  toolName: string,
  policy: ToolSlicePolicy,
): boolean {
  if (policy.exclude.some((pattern) => matchesGlob(toolName, pattern))) {
    return false;
  }
  if (
    policy.include.length > 0 &&
    !policy.include.some((pattern) => matchesGlob(toolName, pattern))
  ) {
    return false;
  }
  return true;
}

export function filterToolsByPolicy(
  tools: CachedToolInfo[],
  policy: ToolSlicePolicy,
): CachedToolInfo[] {
  return tools.filter((tool) => isToolAllowed(tool.name, policy));
}

function matchesGlob(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexBody = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${regexBody}$`).test(value);
}
