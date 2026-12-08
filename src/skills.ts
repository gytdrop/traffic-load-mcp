import fs from "node:fs/promises";
import path from "node:path";
import type { LoadedSkill, SkillMetadata } from "./types.js";

/**
 * Parse minimal YAML frontmatter (name, description, tags) without adding a
 * third-party YAML dependency. Handles single-line, folded (`>-`/`>`), and
 * inline array (`[a, b]`) frontmatter values.
 */
export function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string,
): { name: string; description: string; tags: string[] } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match || !match[1]) {
    return { name: fallbackName, description: "", tags: [] };
  }

  const lines = match[1].split(/\r?\n/);
  const fields: Record<string, string> = {};
  let activeKey: string | null = null;

  for (const line of lines) {
    const keyMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (keyMatch && keyMatch[1]) {
      activeKey = keyMatch[1];
      const val = (keyMatch[2] ?? "").trim();
      fields[activeKey] = val === ">-" || val === ">" || val === "|" ? "" : val;
    } else if (activeKey && /^\s+/.test(line)) {
      const existing = fields[activeKey] ?? "";
      fields[activeKey] = existing
        ? `${existing} ${line.trim()}`
        : line.trim();
    }
  }

  const rawName = stripQuotes(fields["name"] ?? fallbackName);
  const description = stripQuotes(fields["description"] ?? "");
  const tags = parseInlineArray(fields["tags"] ?? "");

  return {
    name: rawName || fallbackName,
    description,
    tags,
  };
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineArray(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return [];
  }
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((item) => stripQuotes(item))
    .filter((item) => item.length > 0);
}

/**
 * Scan the parked skills directory one level deep and index only frontmatter
 * metadata so discovery has zero full-body memory overhead.
 */
export async function indexParkedSkills(
  skillsDir: string,
): Promise<Map<string, SkillMetadata>> {
  const index = new Map<string, SkillMetadata>();
  let entries;
  try {
    entries = await fs.readdir(skillsDir, { withFileTypes: true });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return index;
    }
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const dirPath = path.join(skillsDir, entry.name);
    const skillFilePath = path.join(dirPath, "SKILL.md");
    try {
      const head = await readHead(skillFilePath, 4096);
      const parsed = parseSkillFrontmatter(head, entry.name);
      index.set(parsed.name, {
        name: parsed.name,
        description: parsed.description,
        tags: parsed.tags,
        dirPath,
        skillFilePath,
      });
    } catch {
      // Skip directories without a readable SKILL.md
    }
  }

  return index;
}

async function readHead(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Read full SKILL.md content and attach its resolved base directory path. */
export async function loadSkillPayload(
  meta: SkillMetadata,
): Promise<LoadedSkill> {
  const content = await fs.readFile(meta.skillFilePath, "utf8");
  return {
    name: meta.name,
    description: meta.description,
    baseDir: meta.dirPath,
    content,
  };
}
