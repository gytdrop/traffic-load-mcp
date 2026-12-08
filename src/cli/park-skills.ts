#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CORE_SKILLS = [
  "accidental-data-loss-prevention",
  "enforcing-resource-attribution",
  "gravitas",
  "gravitas-highstakes",
  "gravitas-python",
  "gravitas-typescript",
  "clean-code-guard",
  "prompt-translator",
  "skill-repair",
];

export interface ParkSkillsOptions {
  sourceDir?: string | undefined;
  targetDir?: string | undefined;
  keep?: string[] | undefined;
  apply?: boolean | undefined;
  unpark?: boolean | undefined;
}

export interface ParkSkillsResult {
  mode: "park" | "unpark";
  applied: boolean;
  moved: string[];
  kept: string[];
  skippedExisting: string[];
}

/**
 * Move non-core skills between Antigravity's auto-discovered `~/.gemini/config/skills/`
 * and `traffic-load-mcp`'s parked silo `~/.gemini/traffic-load/skills/`.
 */
export async function runParkSkills(
  options: ParkSkillsOptions = {},
): Promise<ParkSkillsResult> {
  const apply = options.apply ?? false;
  const unpark = options.unpark ?? false;
  const activeSkillsDir =
    options.sourceDir ?? path.join(os.homedir(), ".gemini", "config", "skills");
  const parkedSkillsDir =
    options.targetDir ??
    path.join(os.homedir(), ".gemini", "traffic-load", "skills");

  const fromDir = unpark ? parkedSkillsDir : activeSkillsDir;
  const toDir = unpark ? activeSkillsDir : parkedSkillsDir;
  const keepSet = new Set([
    ...DEFAULT_CORE_SKILLS,
    ...(options.keep ?? []),
  ]);

  const entries = await readSkillDirs(fromDir);
  const moved: string[] = [];
  const kept: string[] = [];
  const skippedExisting: string[] = [];

  if (apply) {
    await fs.mkdir(toDir, { recursive: true });
  }

  for (const name of entries) {
    if (!unpark && keepSet.has(name)) {
      kept.push(name);
      continue;
    }

    const srcPath = path.join(fromDir, name);
    const destPath = path.join(toDir, name);
    if (await pathExists(destPath)) {
      skippedExisting.push(name);
      continue;
    }

    if (apply) {
      await moveDir(srcPath, destPath);
    }
    moved.push(name);
  }

  return {
    mode: unpark ? "unpark" : "park",
    applied: apply,
    moved,
    kept,
    skippedExisting,
  };
}

async function readSkillDirs(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function moveDir(srcPath: string, destPath: string): Promise<void> {
  try {
    await fs.rename(srcPath, destPath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "EXDEV"
    ) {
      await fs.cp(srcPath, destPath, { recursive: true });
      await fs.rm(srcPath, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

function parseCliArgs(argv: string[]): ParkSkillsOptions {
  const apply = argv.includes("--apply");
  const unpark = argv.includes("--unpark");
  const keepIdx = argv.indexOf("--keep");
  const keepRaw = keepIdx >= 0 ? argv[keepIdx + 1] : undefined;
  const keep = keepRaw
    ? keepRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return { apply, unpark, keep };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  runParkSkills(opts)
    .then((res) => {
      const prefix = res.applied ? "[applied]" : "[dry-run]";
      process.stdout.write(
        `${prefix} mode=${res.mode} moved=${res.moved.length} kept=${res.kept.length} skipped=${res.skippedExisting.length}\n`,
      );
      if (!res.applied) {
        process.stdout.write("Re-run with --apply to move directories.\n");
      }
    })
    .catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`park-skills failed: ${msg}\n`);
      process.exit(1);
    });
}
