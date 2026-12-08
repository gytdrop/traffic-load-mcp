import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runParkSkills } from "../src/cli/park-skills.js";

describe("park-skills CLI", () => {
  let tempRoot: string;
  let activeDir: string;
  let parkedDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "park-skills-test-"));
    activeDir = path.join(tempRoot, "active-skills");
    parkedDir = path.join(tempRoot, "parked-skills");

    for (const name of ["gravitas", "clean-code-guard", "postgres", "veo-video"]) {
      await fs.mkdir(path.join(activeDir, name), { recursive: true });
      await fs.writeFile(
        path.join(activeDir, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: test\n---\n`,
        "utf8",
      );
    }
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("dry-run reports moves without modifying directories", async () => {
    const res = await runParkSkills({
      sourceDir: activeDir,
      targetDir: parkedDir,
      apply: false,
    });
    expect(res.applied).toBe(false);
    expect(res.kept).toEqual(["clean-code-guard", "gravitas"]);
    expect(res.moved).toEqual(["postgres", "veo-video"]);
    await expect(fs.access(path.join(activeDir, "postgres"))).resolves.toBeUndefined();
  });

  it("parks non-core skills and unparks them cleanly", async () => {
    const parked = await runParkSkills({
      sourceDir: activeDir,
      targetDir: parkedDir,
      apply: true,
    });
    expect(parked.moved).toEqual(["postgres", "veo-video"]);
    await expect(fs.access(path.join(parkedDir, "postgres", "SKILL.md"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(activeDir, "gravitas", "SKILL.md"))).resolves.toBeUndefined();

    const unparked = await runParkSkills({
      sourceDir: activeDir,
      targetDir: parkedDir,
      apply: true,
      unpark: true,
    });
    expect(unparked.moved).toEqual(["postgres", "veo-video"]);
    await expect(fs.access(path.join(activeDir, "postgres", "SKILL.md"))).resolves.toBeUndefined();
  });
});
