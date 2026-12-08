# Traffic Load MCP (`traffic-load-mcp`) — On-Demand Session Loader Architecture

> **Status**: Architecture & Implementation Blueprint  
> **Scope**: Antigravity startup minimization, on-demand MCP & Skill shipping, and zero-residue session teardown

---

## 1. Problem Statement

By default, Antigravity discovers and initializes customization surfaces when the application opens or a session initializes:

- **MCP Servers** declared in `~/.gemini/config/mcp_config.json` (global) and enabled plugin `mcp_config.json` files are connected up front, and their tools are discovered and added to the agent's toolset.
- **Skills** discovered across workspace roots (`.agents/skills/*/SKILL.md`, `skills.json`), global configuration (`~/.gemini/config/`), and enabled plugins inject their `name` and `description` metadata into context via progressive disclosure.
- **Plugins** enabled in `config.json` load their bundled skills, rules, hooks, and MCP servers together.

As the number of installed MCP servers, plugins, and skills grows, opening Antigravity incurs:

1. **Cold-start latency & process overhead**: Local `stdio` MCP servers spawn and remote Streamable HTTP endpoints connect even when the current session never uses them.
2. **Context budget pressure**: Large tool catalogs and dozens of skill descriptions consume prompt budget (and can trigger skill/tool exclusion when context budgets fill).
3. **Cross-task bleed**: Tools enabled for one workflow remain attached across unrelated future sessions unless manually disabled.

---

## 2. Core Design Goal

Connect **only one MCP server** when Antigravity starts: **`traffic-load-mcp`**.

`traffic-load-mcp` acts as a lightweight **session router and capability API** that keeps Antigravity minimal at launch, ships only the MCP servers and skills required for the active task from a parked **silo**, **ships them back to the silo as soon as the task completes** while recording the task's tool/skill manifest in an **ephemeral temp checklist file**, **re-ships them from that checklist on the next prompt** when needed, and wipes all ephemeral state on quit so the next Antigravity launch starts back at the single-MCP baseline.

### Lifecycle Invariants

| Lifecycle Phase | Expected System State |
| :--- | :--- |
| **1. App Startup (Cold Start)** | Antigravity connects **only** to `traffic-load-mcp`. Zero downstream MCP servers are spawned; parked skills/bundles remain in the silo, and no temp checklist exists yet. |
| **2. Discovery (Idle / Pre-Load)** | The agent can query `traffic-load-mcp`'s lightweight local catalog (`traffic_catalog`) to inspect available MCPs, skills, and bundles in the silo without launching anything. |
| **3. Task Start (Ship from Silo)** | When a task requires specific tools or workflows, `traffic_ship` / `traffic_call` spawns only the needed MCPs, returns the needed skills, and writes/updates the session's **temp checklist file** (`/tmp/traffic-load/<session>/checklist.json`). |
| **4. Active Task Execution** | Only the task's shipped MCPs stay running; unrelated MCPs and skills remain dormant in the silo. |
| **5. Task Completion (Return to Silo)** | Once the task finishes (explicit `traffic_unload(return_to_silo=true)` or a `Stop` hook when the turn is `fullyIdle`), `traffic-load-mcp` **ships the MCPs and skills back to the silo** (stops child MCP processes, frees memory) while preserving the **temp checklist file** for that session. |
| **6. Next Prompt (Checklist Re-Ship)** | On the user's next prompt, `traffic-load-mcp` (guided by `PreInvocation` / agent check) inspects the temp checklist file: if the follow-up continues the same workflow, it immediately **re-ships** those recorded MCPs/skills from the silo; if the prompt shifts to a different task, it updates the checklist and ships only the new set. |
| **7. Quit / Session End** | When Antigravity exits, any remaining child MCP processes are terminated, the **temp checklist file is deleted**, and permanent config files remain untouched. |
| **8. Next App Startup** | Antigravity reads the unchanged baseline `mcp_config.json` and again starts **only** `traffic-load-mcp`. |

---

## 3. Architecture Overview

```text
+-----------------------------------------------------------------------+
| Antigravity Host                                                      |
|                                                                       |
|  Startup Config (~/.gemini/config/mcp_config.json)                    |
|    └── mcpServers: { "traffic-load-mcp": ... }   <-- ONLY 1 SERVER   |
|                                                                       |
|  Agent Toolset at Boot                                                |
|    └── traffic_catalog / traffic_ship / traffic_inspect /             |
|        traffic_call / traffic_status / traffic_unload                 |
+-----------------------------------+-----------------------------------+
                                    | Stdio (JSON-RPC)
                                    v
+-----------------------------------------------------------------------+
| traffic-load-mcp (Single Bootstrap Broker Process)                    |
|                                                                       |
|  1. Silo (Offline Registry & Parked Skills — Zero Idle Footprint)     |
|     - ~/.gemini/traffic-load/registry.json  (parked MCP definitions)  |
|     - ~/.gemini/traffic-load/skills/        (parked SKILL.md store)   |
|     - ~/.gemini/traffic-load/bundles.json   (named preset packs)      |
|                                                                       |
|  2. Ephemeral Session State & Temp Checklist (Wiped on App Quit)      |
|     - activeMcps:    Map<mcpId, ManagedClientSession>                 |
|     - activeSkills:  Map<skillId, LoadedSkillPayload>                 |
|     - checklist:     /tmp/traffic-load/<session>/checklist.json       |
|     - childPids:     ProcessGroup (reaped on task end / stdin EOF)    |
+--------+--------------------------+--------------------------+--------+
         | (shipped out for task; returned to silo on task completion)
         v                          v                          v
  +--------------+          +---------------+          +---------------+
  | github MCP   |          | postgres MCP  |          | Parked Skills |
  | (Stdio/HTTP) |          | (Stdio)       |          | (SKILL.md)    |
  +--------------+          +---------------+          +---------------+
    Active only during task; returned to silo on task completion & re-shipped
    on next prompt via temp checklist if needed; checklist deleted on quit
```

### Precedent in Antigravity

This follows the same lazy-router pattern already used by `craft-router` (which exposes `craft_apps`, `craft_tools`, and `craft_call` so individual Craft apps are inspected without launching and started lazily only on first non-metadata tool call), generalized across **all** user MCPs and parked skills.

---

## 4. Storage Layout & Separation of Baseline vs. Parked Capabilities

To guarantee that quitting Antigravity always returns everything to its baseline state, **`traffic-load-mcp` never edits `~/.gemini/config/mcp_config.json` or `~/.gemini/config/config.json` during a session**. Instead, baseline configuration stays immutable and parked capabilities live in a separate registry directory.

### 4.1 Baseline Host Config (`~/.gemini/config/mcp_config.json`)

Only `traffic-load-mcp` is registered directly with Antigravity:

```json
{
  "mcpServers": {
    "traffic-load-mcp": {
      "command": "node",
      "args": ["/path/to/traffic-load-mcp/dist/index.js"],
      "env": {
        "TRAFFIC_REGISTRY": "~/.gemini/traffic-load/registry.json",
        "TRAFFIC_SKILLS_DIR": "~/.gemini/traffic-load/skills",
        "TRAFFIC_IDLE_TTL_SEC": "1800"
      }
    }
  }
}
```

### 4.2 Parked Registry (`~/.gemini/traffic-load/registry.json`)

Contains all MCP servers and optional capability bundles that used to live in `mcp_config.json`, plus cached lightweight metadata (tags, summary, cached tool names) so discovery requires zero process spawns:

```json
{
  "version": 1,
  "mcps": {
    "github": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "envRefs": ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      "tags": ["git", "prs", "issues"],
      "summary": "GitHub repositories, pull requests, and issues."
    },
    "postgres": {
      "transport": "stdio",
      "command": "postgres-mcp",
      "args": [],
      "tags": ["sql", "database"],
      "summary": "Read/query PostgreSQL schemas and tables."
    },
    "remote-docs": {
      "transport": "streamable-http",
      "url": "https://mcp.example.com/mcp",
      "tags": ["docs"],
      "summary": "Remote documentation MCP over Streamable HTTP."
    }
  },
  "bundles": {
    "backend-db": {
      "description": "Database inspection and API debugging",
      "mcps": ["postgres"],
      "skills": ["api-contract-testing", "fastapi-pro"]
    },
    "web-audit": {
      "description": "Browser verification and accessibility checks",
      "mcps": ["playwright-auditor"],
      "skills": ["a11y-debugging", "no-slop-ui"]
    }
  }
}
```

### 4.3 Parked Skills Store (`~/.gemini/traffic-load/skills/`)

Non-core skills that do not need to be advertised in every startup prompt are stored outside Antigravity's auto-discovered roots (`.agents/skills/`, `~/.gemini/config/skills/`) using standard skill directory structure:

```text
~/.gemini/traffic-load/skills/
└── <skill_name>/
    ├── SKILL.md
    ├── scripts/
    ├── references/
    └── resources/
```

`traffic-load-mcp` indexes only `name`, `description`, and `tags` from YAML frontmatter at startup (in memory, <1 KB per 10 skills) and loads full `SKILL.md` bodies only when shipped.

> **Note on Always-On Core Skills**: Critical safety or workflow rules/skills that must apply before any tool is called (e.g., repository `GEMINI.md` rules, `accidental-data-loss-prevention`, `enforcing-resource-attribution`, `gravitas*`, `clean-code-guard`, `prompt-translator`, `skill-repair`) should remain in normal `.agents/` or `~/.gemini/config/skills/` locations so they are never bypassed.

### 4.3.1 CLI Migration Helpers (`init` & `park-skills`)

- **`traffic-load-mcp` Init (`dist/cli/init.js`)**:
  - Reads `~/.gemini/config/mcp_config.json`, migrates all MCP definitions into `~/.gemini/traffic-load/registry.json`, backs up the original config (`mcp_config.json.bak.<timestamp>`), and writes a `traffic-load-mcp`-only `mcp_config.json` (dry-run by default; pass `--apply` to write).
- **Skill Parking (`dist/cli/park-skills.js`)**:
  - Moves task-specific skills from `~/.gemini/config/skills/` into `~/.gemini/traffic-load/skills/` while keeping the core safety/reliability allowlist active in `~/.gemini/config/skills/` (dry-run by default; pass `--apply` to move, `--keep a,b` to add extra skills to keep active, or `--unpark --apply` to restore all parked skills back to `~/.gemini/config/skills/`).

### 4.4 Ephemeral Temp Checklist File (`/tmp/traffic-load/<session_id>/checklist.json`)

To support shipping MCPs back to the silo on task completion while enabling fast, accurate re-shipping on the next prompt, `traffic-load-mcp` maintains a **temporary checklist file** in volatile/temp storage (never in `~/.gemini/config/`):

```json
{
  "sessionId": "conv-819415db",
  "brokerPid": 48210,
  "taskState": "siloed",
  "lastUpdatedAt": "2026-12-08T17:55:00Z",
  "checkedItems": {
    "mcps": ["github", "postgres"],
    "skills": ["api-contract-testing"],
    "bundles": []
  },
  "lastTaskSummary": "Inspect PR status and query users table"
}
```

- **`taskState`**:
  - `"active"`: Listed MCPs/skills are currently shipped out and running.
  - `"siloed"`: The previous task completed and its MCPs were returned to the silo, **but** the checklist remembers what was needed so the next prompt can re-ship them cleanly.
- **Lifetime**: Created on first `traffic_ship` / `traffic_call` in the session, updated whenever capabilities are shipped or returned to silo, and **deleted on Antigravity quit** (and swept on next startup if a crash left stale temp files behind).

---

## 5. `traffic-load-mcp` API Surface (Bootstrap Tools)

`traffic-load-mcp` exposes a fixed, minimal set of **6 tools** at startup:

### 1. `traffic_catalog`
Search or list parked MCPs, skills, and bundles **without launching any downstream server**.

- **Inputs**:
  - `query?: string` — keyword or capability filter (e.g., `"postgres"`, `"browser"`, `"deploy"`).
  - `kind?: "all" | "mcp" | "skill" | "bundle"` (default `"all"`).
- **Output**: Compact list of matching IDs, `kind`, `summary`, `tags`, and current `loaded: boolean` status.

### 2. `traffic_ship`
Provision and attach only the required MCPs, skills, or bundles for the active task (or re-ship directly from the session's temp checklist).

- **Inputs**:
  - `mcps?: string[]` — MCP IDs from `registry.json` to start/connect.
  - `skills?: string[]` — Skill IDs to retrieve and activate for this task.
  - `bundles?: string[]` — Named bundle presets expanding into `mcps` + `skills`.
  - `from_checklist?: boolean` (default `false` — when `true`, reads `checkedItems` from `/tmp/traffic-load/<session_id>/checklist.json` and re-ships the previous task's MCPs/skills from the silo).
  - `checklist_mode?: "merge" | "replace"` (default `"merge"` — controls whether newly shipped items append to or replace the temp checklist).
  - `include_tool_schemas?: boolean` (default `false`; returns compact tool signatures unless full JSON schemas are requested).
- **Behavior**:
  1. Resolves target IDs from explicit arguments and/or the temp checklist (`from_checklist=true`), validating every ID against `registry.json` and the skill index.
  2. Spawns `stdio` child processes (or initializes Streamable HTTP clients) only for `mcps` not already active in the current task.
  3. Runs MCP `initialize` + `tools/list` on newly started MCPs and caches their tool schemas in session memory.
  4. Reads `SKILL.md` contents and resolves absolute paths to `scripts/` and `references/` for requested `skills`.
  5. Writes/updates `/tmp/traffic-load/<session_id>/checklist.json` with `taskState: "active"` and returns a structured **Task Manifest** containing connected MCP tool signatures and shipped skill instructions.

### 3. `traffic_inspect`
Inspect cached or live tool schemas for a single MCP (optionally filtered by substring) without loading unrelated servers.

- **Inputs**:
  - `mcp: string` (required)
  - `filter?: string`
  - `include_schemas?: boolean` (default `false`)
  - `start_if_needed?: boolean` (default `false` — uses cached schema metadata when available)

### 4. `traffic_call`
Execute a tool on a shipped (or auto-shipped) downstream MCP server.

- **Inputs**:
  - `mcp: string` (required)
  - `tool: string` (required)
  - `arguments?: object`
  - `timeout_sec?: number` (default `120`)
  - `auto_ship?: boolean` (default `true` — lazily starts the target MCP if it is in `registry.json` and not yet active)
- **Behavior**: Routes `tools/call` over the active downstream MCP client, updates the server's `last_used_at` timestamp (for idle TTL eviction), and returns the downstream MCP result verbatim.

### 5. `traffic_status`
Inspect what is currently shipped vs. siloed in the running session, including the current temp checklist contents.

- **Output**: Active MCP PIDs/transports, uptime, last-used timestamps, idle TTL countdown, currently loaded skill IDs, and the current temp checklist (`taskState`, `checkedItems`).

### 6. `traffic_unload`
Ship MCPs and skills **back to the silo** on task completion (or reset the checklist completely).

- **Inputs**:
  - `mcps?: string[]`
  - `skills?: string[]`
  - `all?: boolean` (default `false`)
  - `return_to_silo?: boolean` (default `true` — stops child MCPs and unloads active skills while **keeping** `checkedItems` in `/tmp/traffic-load/<session_id>/checklist.json` with `taskState: "siloed"` so the next prompt can re-ship them if needed; set `false` or pass `clear_checklist=true` to wipe the checklist too).
  - `clear_checklist?: boolean` (default `false`)

---

## 6. End-to-End Execution Flow

```text
User opens Antigravity
  │
  ▼
Antigravity reads ~/.gemini/config/mcp_config.json
  └─► Starts ONLY `traffic-load-mcp` (all other MCPs & skills remain in silo)
  │
  ▼
Prompt 1: "Check the failing PR on GitHub and query our Postgres users table"
  │
  ├─► Agent calls `traffic_catalog(query="github postgres")`
  │     └─► Returns matching IDs from silo without launching anything
  │
  ├─► Agent calls `traffic_ship(mcps=["github", "postgres"], skills=[...])`
  │     ├─► Spawns `github` & `postgres` MCPs ONLY from silo
  │     ├─► Writes temp checklist `/tmp/traffic-load/<session>/checklist.json` (`taskState: "active"`)
  │     └─► Returns compact tool signatures + shipped SKILL.md instructions
  │
  ├─► Agent executes task via `traffic_call(...)`
  │
  ▼
Task 1 Completes (explicit `traffic_unload(all=true, return_to_silo=true)` or `Stop` hook on idle)
  │
  ├─► `traffic-load-mcp` ships `github` & `postgres` BACK TO SILO (terminates child processes)
  └─► Updates temp checklist `taskState: "siloed"` (remembers `["github", "postgres"]` + skills)
  │
  ▼
Prompt 2 (Next Prompt in same session): "Now also check the latest PR comments"
  │
  ├─► `PreInvocation` hook / agent checks temp checklist (`taskState: "siloed"`)
  ├─► Calls `traffic_ship(from_checklist=true)` (or auto-ships on `traffic_call`)
  ├─► Re-ships `github` / `postgres` from silo in one step (or replaces checklist if Prompt 2 is an unrelated task)
  └─► On Task 2 completion ─► Ships back to silo again
  │
  ▼
User quits Antigravity
  │
  ├─► Antigravity closes `traffic-load-mcp` stdin / sends SIGTERM
  ├─► `traffic-load-mcp` kills any active child process group AND deletes temp checklist dir
  └─► `mcp_config.json` was never modified
  │
  ▼
Next time Antigravity opens
  └─► Starts ONLY `traffic-load-mcp` again (no checklist, empty silo state)
```

---

## 7. Teardown, Reset & Fault-Tolerance Guarantees

To ensure *"on quit everything goes back to place"* and *"on task completion everything returns to the silo"* hold even under crashes or abrupt quits:

1. **Zero Persistent Mutation**:
   - Ephemeral session state (`activeMcps`, `activeSkills`) lives in `traffic-load-mcp` memory, and the **temp checklist file** lives strictly under `/tmp/traffic-load/<session_id>/checklist.json` (never inside `~/.gemini/config/` or the workspace repository).
   - `~/.gemini/config/mcp_config.json` and `~/.gemini/config/config.json` are treated as **read-only** at runtime.
2. **Task-End Return-to-Silo**:
   - Calling `traffic_unload(all=true, return_to_silo=true)` (or receiving a task-completion signal from a `Stop` hook) terminates active downstream child processes immediately while preserving the session's temp checklist for fast resume on the next prompt.
   - If the next prompt is unrelated to the previous task, calling `traffic_ship(..., checklist_mode="replace")` overwrites the temp checklist so stale MCPs are not carried forward.
3. **Deterministic Child Process & Temp Checklist Cleanup on Quit**:
   - All spawned `stdio` downstream MCPs are placed in a dedicated process group (`detached` / `setpgid` on POSIX) tracked by `traffic-load-mcp`.
   - `traffic-load-mcp` binds cleanup handlers to:
     - `stdin` `end` / `close` (when Antigravity's Language Server disconnects the stdio pipe),
     - `SIGINT`, `SIGTERM`, `SIGHUP`, and process `exit`.
   - Cleanup sends `SIGTERM` to each child MCP (or process group), waits a short grace period (e.g., 2–3 seconds), escalates to `SIGKILL` if needed, and removes `/tmp/traffic-load/<session_id>/checklist.json`.
4. **Orphan & Crash Recovery on Next Boot**:
   - If the host machine or Antigravity crashes hard (`SIGKILL`), the next startup of `traffic-load-mcp` sweeps any stale PID/checklist directories under `/tmp/traffic-load/`, terminates any orphaned child processes that still match recorded start timestamps, deletes stale checklists, and initializes cleanly with an empty session state.
5. **Idle TTL Eviction (Safety Net)**:
   - Even if no explicit `traffic_unload` or `Stop` hook fires, downstream MCPs unused beyond `TRAFFIC_IDLE_TTL_SEC` are automatically returned to the silo while keeping the temp checklist intact until quit.

---

## 8. Implementation Compatibility: Today vs. Native Host Support

It is important to separate what works **immediately in user-space** from what requires **Antigravity host/runtime support**:

| Capability | Layer A: Pure User-Space Proxy (Works Today) | Layer B: Native Antigravity Runtime Integration (Proposed Enhancement) |
| :--- | :--- | :--- |
| **Single MCP at startup** | Supported today via `~/.gemini/config/mcp_config.json` containing only `traffic-load-mcp`. | Same baseline configuration, or built-in "lazy bootstrap" mode in Antigravity. |
| **On-demand MCP spawning** | `traffic-load-mcp` spawns child MCPs in memory when `traffic_ship` / `traffic_call` runs. | Host manages ephemeral per-session MCP mounts tied to `conversationId`. |
| **How agent invokes shipped MCP tools** | Routed through `traffic_call(mcp, tool, arguments)` (identical to `craft_call` in `craft-router`). | Host subscribes to MCP `notifications/tools/list_changed` and promotes shipped tools directly into the model's native tool declarations mid-session. |
| **On-demand Skills delivery** | Parked skills live outside `.agents/skills/` and `~/.gemini/config/skills/`; `traffic_ship` returns `SKILL.md` content in tool output (or via MCP `resources/read`). | Host supports dynamic session-scoped skill mounting (`SessionStart` / `PreInvocation` hook or MCP `notifications/resources/list_changed`) without touching `skills.json` or `config.json`. |
| **Reset on quit** | Guaranteed by in-memory session state + child process reaping on stdio EOF / exit. | Guaranteed by non-persistent session lease scope in the Antigravity Language Server. |

### Optional Hook Enhancement (`hooks.json`)

Antigravity's `hooks.json` supports `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, and `Stop` command hooks, which map directly to the silo-return + checklist-resume lifecycle:

- **`SessionStart`**: Injects a one-line system reminder telling the agent to query `traffic_catalog` / `traffic_ship` before assuming a tool or skill is unavailable.
- **`Stop` (Return to Silo on Task Completion)**: When a turn terminates cleanly (`terminationReason == "NO_TOOL_CALL"` and `fullyIdle == true`), a `Stop` hook can signal `traffic-load-mcp` (via a local UNIX socket / control pipe tied to the broker PID) to ship active MCPs back to the silo while keeping `/tmp/traffic-load/<session_id>/checklist.json` marked `"siloed"`.
- **`PreInvocation` (Checklist-Guided Next Prompt)**: Before the model runs on a new user prompt, `PreInvocation` receives `conversationId` and `lastUserInput` on stdin. If a `"siloed"` temp checklist exists for that session, the hook can inject a compact `systemMessage` listing the previously checked MCPs/skills (e.g., `Prior task checklist: ["github", "postgres"]. Call traffic_ship(from_checklist=true) if this prompt continues that task, or traffic_ship(..., checklist_mode="replace") for a new task.`) so the agent re-ships only when relevant rather than blindly spawning unused servers.
- Note that `hooks.json` currently executes synchronous shell commands and does **not** expose an `AppQuit` hook or dynamic MCP registration API—which is why process-lifetime cleanup (`stdin` EOF + signal trapping inside `traffic-load-mcp`) remains the primary reliable teardown mechanism on app exit.

---

## 9. Security & Governance Considerations

1. **Credential Isolation**:
   - `registry.json` should store environment variable *names* (`envRefs`) rather than plaintext secrets, inheriting only the specific env vars each child MCP requires when spawned.
2. **Allowlisted Registry Only**:
   - `traffic_ship` must only spawn servers explicitly declared in the user's static `registry.json` (never arbitrary shell commands passed by a prompt or untrusted repo).
3. **Workspace Trust Boundary**:
   - If per-workspace manifests are supported later, project-local `.agents/` requests to ship MCPs should require explicit user approval before executing local binaries.
4. **Plugin Parity**:
   - Plugins packaged with `plugin.json` + `mcp_config.json` + `skills/` can remain disabled in `config.json` (`"enabled": false`) while their MCP definitions and skill paths are mirrored into `traffic-load-mcp`'s parked catalog, preserving clean separation between permanently installed plugins and on-demand session tooling.

---

## 10. Verification Plan (When Implementing `traffic-load-mcp`)

1. **Cold-Start Audit**:
   - Configure `~/.gemini/config/mcp_config.json` with only `traffic-load-mcp`.
   - Start Antigravity and verify via process inspection (`ps`) and UI (**Additional Options (...) > MCP Servers**) that only `traffic-load-mcp` is connected and zero downstream MCP processes exist.
2. **Selective Shipping & Temp Checklist Test**:
   - Call `traffic_catalog` -> verify zero child MCP processes spawned.
   - Call `traffic_ship(mcps=["<target>"], skills=["<skill>"])` -> verify only `<target>` starts, `/tmp/traffic-load/<session_id>/checklist.json` records `taskState: "active"`, `traffic_call` succeeds, and `<skill>` instructions are returned.
3. **Task-Completion Return-to-Silo & Next-Prompt Re-Ship Test**:
   - Complete the task (via `traffic_unload(all=true, return_to_silo=true)` or `Stop` hook on `fullyIdle: true`) -> verify `<target>` child PID exits (`ps` shows 0 downstream MCPs) while `checklist.json` remains with `taskState: "siloed"`.
   - Send a follow-up prompt -> call `traffic_ship(from_checklist=true)` -> verify `<target>` re-ships from the silo cleanly and transitions back to `taskState: "active"`.
4. **Quit & Next-Start Reset Test**:
   - Quit Antigravity -> verify all child MCP processes exit cleanly (`ps` shows 0 leftover child PIDs), `/tmp/traffic-load/<session_id>/checklist.json` is deleted, and `mcp_config.json` checksum/mtime is unchanged.
   - Re-open Antigravity -> verify baseline returns strictly to `traffic-load-mcp` only with no stale checklist.

---

## 11. Trade-Offs, Edge Cases & Practical Mitigations

| Concern | Severity | Practical Mitigation |
| :--- | :--- | :--- |
| **Single point of failure (`traffic-load-mcp` crash)** | Low | Isolate every downstream MCP call in `try/catch` so a crashed child MCP returns a clean error without taking down the broker. On restart, sweep stale `/tmp/traffic-load/` PIDs and reload the temp checklist. |
| **Child-process reaping & checklist cleanup** | Real | Spawn `stdio` children in a dedicated process group (`detached` / `setpgid`), trap `stdin` `end`/`close` + `SIGTERM`/`SIGINT`/`exit`, escalate `SIGTERM` -> 2s grace -> `SIGKILL`, and sweep stale PIDs on next boot. |
| **Extra hop (`traffic_call` vs. native tools)** | Negligible | `craft-router` already proves this pattern in Antigravity (Layer A). Long-term (Layer B), emit `notifications/tools/list_changed` for native tool promotion. |
| **Risk of missing a core skill** | Negligible | Never park always-on rules/safety skills (`GEMINI.md`, core guardrails) in the silo; only park **task-specific** skills (e.g., `postgres`, `playwright`, `blender`). |
| **Initial setup friction** | One-time | Provide a `traffic-load init` script that backs up `~/.gemini/config/mcp_config.json`, generates `registry.json`, and sets `mcp_config.json` to `traffic-load-mcp` only. |
| **First-call spawn delay (~0.2–1.5s)** | Mostly negligible | Ship all needed MCPs for a task in **parallel** inside one `traffic_ship` call, and use a **30–60s idle grace period** before returning to the silo so rapid multi-turn follow-ups stay warm. |

### Additional Implementation Notes
- **Zero Protocol Rewrites**: Existing MCP servers (`stdio` or `streamable-http`) and `SKILL.md` directories work **unmodified**; only their registration/storage location changes.
- **Relative Paths in Parked `SKILL.md`**: When `traffic_ship` returns a parked skill from `~/.gemini/traffic-load/skills/<name>/`, prepend the **resolved absolute skill directory path** so the agent resolves `./scripts/` and `./references/` correctly instead of looking in the workspace root.
- **`stdio` vs. `streamable-http` Teardown**: Returning `stdio` MCPs to the silo terminates their child process group; returning `streamable-http` MCPs simply closes the client session.
