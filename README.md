# `traffic-load-mcp`

**Single-bootstrap MCP & Skill router for Antigravity** — connects **only one MCP server** at startup, ships only the MCPs and skills required for the active task from a parked **silo**, returns them to the silo on task completion (via an ephemeral temp checklist for follow-up prompts), and resets cleanly on quit.

![Traffic Load MCP Token Savings and Startup Footprint](./docs/token-savings.svg)

---

## Why `traffic-load-mcp`?

By default, AI coding hosts eagerly connect every configured MCP server and scan every global skill at startup. As your toolset grows, every session pays:

- **Cold-start latency & process overhead** from spawning unused `stdio` servers and HTTP connections.
- **Per-turn prompt bloat** from injecting dozens of tool listings, schemas, and skill descriptions on every model call.
- **Context budget exhaustion** when large skill catalogs exceed host limits and force truncation.

`traffic-load-mcp` solves this **without modifying any existing MCP server or `SKILL.md` file**:

1. **Cold Start**: Only `traffic-load-mcp` (6 lightweight tools) starts with Antigravity.
2. **Ship on Demand**: `traffic_ship` / `traffic_call` spawns only the MCPs and loads only the parked skills needed for the current task.
3. **Return to Silo + Temp Checklist**: When a task finishes (`traffic_unload` or idle TTL), downstream child MCPs are terminated ("returned to the silo") while an ephemeral `/tmp/traffic-load/<session>/checklist.json` remembers what was used so the next prompt can re-ship in one call (`from_checklist: true`).
4. **Zero-Residue Quit**: On exit (`stdin` EOF / `SIGTERM` / `SIGINT`), all child PIDs are reaped and the temp checklist is deleted. Next launch starts clean again.

---

## Token Savings Breakdown

Based on a **21-day measured Antigravity workload** (**112 conversations**, **13,510 transcript entries**) migrating **11 global MCP servers** (**118 tools**, **95,223 bytes** of cached schemas) and parking **64 of 73 global skills** (keeping **9 core safety/workflow skills** always-on):

| Timeframe | Sessions (Est.) | MCP-Only Savings *(Lazy + Schemas)* | Combined Savings *(MCPs + Parked Skills)* |
| :--- | :---: | :---: | :---: |
| **Per Model Call** | — | ~325 – 420 *(listing)* + schemas | **~2,300 – 4,400 tokens / call** |
| **1 Week** | ~37 | ~0.8M – 1.7M tokens | **~3.8M – 10.0M tokens** |
| **3 Weeks (Measured)** | **112** | **~2.5M – 5.2M tokens** | **~11.5M – 30.0M tokens** |
| **1 Month (30 days)** | ~160 | ~3.6M – 7.4M tokens | **~16.4M – 42.9M tokens** |
| **1 Quarter (90 days)** | ~480 | ~10.8M – 22.2M tokens | **~49.2M – 128.6M tokens** |

> *Estimates assume ~4 bytes/token and ~4,500–6,500 model calls per 13,510 transcript entries. Actual savings vary with prompt frequency and how often parked MCPs/skills are shipped.*

---

## Architecture & Lifecycle

![Traffic Load MCP Architecture and Lifecycle](./docs/architecture-lifecycle.svg)

See [docs/traffic-load-mcp-architecture.md](./docs/traffic-load-mcp-architecture.md) for the full design specification, registry schema, hook integration (`SessionStart`, `Stop`, `PreInvocation`), and trade-off analysis.

---

## Quickstart

### 1. Install & Build

```bash
git clone https://github.com/gytdrop/traffic-load-mcp.git
cd traffic-load-mcp
npm install
npm run build
```

### 2. Migrate `mcp_config.json` (Safe Dry-Run First)

```bash
# Preview migration without modifying files
node dist/cli/init.js

# Apply: backs up ~/.gemini/config/mcp_config.json, writes ~/.gemini/traffic-load/registry.json,
# and configures Antigravity to start only traffic-load-mcp
node dist/cli/init.js --apply
```

### 3. Park Task-Specific Global Skills (Optional, Reversible)

```bash
# Preview which skills stay active (9 core safety/workflow skills) vs. move to the silo
node dist/cli/park-skills.js

# Move non-core skills into ~/.gemini/traffic-load/skills/
node dist/cli/park-skills.js --apply

# Restore all parked skills back to ~/.gemini/config/skills/ anytime
node dist/cli/park-skills.js --unpark --apply
```

Restart Antigravity after applying changes.

---

## Bootstrap API (7 Tools)

| Tool | Purpose |
| :--- | :--- |
| `traffic_catalog` | Search parked MCPs, virtual slices, skills, and bundles offline without launching anything. |
| `traffic_ship` | Spawn requested MCPs in parallel, load parked `SKILL.md`s (with resolved `baseDir`), and update `/tmp/traffic-load/<session>/checklist.json`. Supports virtual slices, `from_checklist=true`, and `checklist_mode="merge" \| "replace"`. |
| `traffic_inspect` | Filter and inspect cached or live tool schemas for a single MCP or virtual slice. |
| `traffic_call` | Route `tools/call` to a downstream MCP (auto-ships by default if parked), enforcing virtual slice allowlists and `globalExclude` / per-server denylists. |
| `traffic_status` | Show active MCP PIDs, uptimes, idle timers, loaded skills, and current temp checklist state. |
| `traffic_unload` | Return active MCPs/skills to the silo (`return_to_silo=true` keeps checklist `"siloed"` for next prompt; `clear_checklist=true` deletes it). |
| `traffic_audit` | Measure tool counts, raw schema bytes, estimated tokens (`~bytes / 4`), and persistent miss-rate telemetry (`totalMisses`, `overallMissRate`, `promotionCandidates`) per MCP/slice. |

---

## Virtual Slicing & Safety Denylists

To prevent monolithic MCPs (e.g., 40+ tools) from flooding context or exposing destructive actions, `registry.json` supports `globalExclude`, per-MCP `include`/`exclude` globs, and virtual `slices`:

```json
{
  "version": 1,
  "globalExclude": ["*_delete*", "*_drop*", "*_destroy*"],
  "mcps": {
    "github": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "envRefs": ["GITHUB_PERSONAL_ACCESS_TOKEN"]
    }
  },
  "slices": {
    "github-read": {
      "target": "github",
      "include": ["get_*", "list_*", "search_*"],
      "summary": "Read-only GitHub slice"
    }
  }
}
```

Virtual slices share the underlying physical MCP process and enforce allow/deny policies at `traffic_ship`, `traffic_inspect`, **and** `traffic_call` time.

---

## What Can vs. Cannot Be Solved at the Router Layer

| Bottleneck | Solvable by Router? | Mechanism | Hard Limitation / Reality Check |
| :--- | :---: | :--- | :--- |
| **Monolithic tool counts** (40+ tools in one MCP) | **Yes** | Virtual Slicing (`include`/`exclude` globs on `tools/list`) | Requires manual slice profiles or consistent upstream tool naming. |
| **Destructive tool exposure** (`*_delete*`, `*_drop*`) | **Yes** | Regex/glob denylists enforced at `ship`, `inspect`, and `call` | Filters by tool name only; cannot stop a generic `run_sql` tool from running `DROP TABLE`. |
| **Verbose JSON schemas** | **Two-stage** | `include_tool_schemas: false` by default + `traffic_inspect` | Does not minify/truncate schema prose, avoiding hallucinated tool arguments. |
| **Child process RAM / boot latency** | **No** | — | Slicing a 50-tool monolith down to 3 tools still spawns the full upstream Node/Python process. |
| **"God Tools"** (1 tool with a 10 KB schema) | **No** | — | Filtering by tool name cannot shrink a single massive polymorphic `inputSchema`. |
| **KV / Prompt Cache invalidation** | **Layer A avoids** | Static 6/7-tool top-level surface | Layer A avoids busting the model's tool-prefix cache; mutating top-level `tools/list` mid-session (Layer B `list_changed`) would invalidate prefix caches. |

---

## Testing & Verification

### Automated Test Suite

```bash
npm run typecheck   # tsc --noEmit (strict mode + noUncheckedIndexedAccess + exactOptionalPropertyTypes)
npm run build       # Compile TypeScript to dist/
npm test            # Vitest integration & CLI suite
```

#### What Is Tested

1. **Broker End-to-End Lifecycle** ([`tests/broker.test.ts`](tests/broker.test.ts) using real stdio child MCP [`tests/fixtures/mock-mcp.mjs`](tests/fixtures/mock-mcp.mjs)):
   - **Cold start**: `initialize()` + `catalog()` spawns zero child processes.
   - **Bundle shipping & execution**: `ship({ bundles })` spawns only the target MCP, resolves parked `SKILL.md` `baseDir`, writes `checklist.json` (`taskState: "active"`), and executes `traffic_call`.
   - **Return to silo & checklist re-ship**: `unload({ all: true, returnToSilo: true })` terminates the child PID (`isProcessAlive(pid) === false`), preserves `checklist.json` as `"siloed"`, and `ship({ fromChecklist: true })` re-ships cleanly.
   - **Per-server error isolation**: Shipping a broken MCP alongside a healthy MCP in parallel reports the failure in `errors` without crashing the broker or blocking healthy servers.
   - **Shutdown cleanup**: `shutdown()` reaps all child PIDs and deletes `/tmp/traffic-load/<session_id>/`.
   - **Crash recovery**: `initialize()` sweeps stale runtime directories whose recorded `brokerPid` is no longer alive.
2. **Skill Parking CLI** ([`tests/park-skills.test.ts`](tests/park-skills.test.ts)):
   - **Dry-run safety**: Verifies `runParkSkills({ apply: false })` leaves directories untouched.
   - **Park & unpark round-trip**: Verifies core skills remain in place while non-core skills move to the silo and restore cleanly with `unpark: true`.

---

## License

[MIT](./LICENSE) © 2026 Shaik Akthar
