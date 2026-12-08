import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkDesiredSkills } from "./skills-dir.js";

describe("linkDesiredSkills", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skills-dir-test-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const skill = async (name: string) => {
    const source = path.join(root, "sources", name);
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), `# ${name}\n`);
    return source;
  };

  it("links only desired, existing skills under their runtime names", async () => {
    const entries = [
      { key: "acme/alpha", runtimeName: "alpha", source: await skill("alpha") },
      { key: "acme/beta", runtimeName: "beta", source: await skill("beta") },
      { key: "acme/gone", runtimeName: "gone", source: path.join(root, "nowhere"), sourceStatus: "missing" as const },
    ];
    const targetDir = path.join(root, "run", "skills");

    const linked = await linkDesiredSkills({ targetDir, entries, desiredKeys: ["acme/alpha", "acme/gone"] });

    expect(linked).toEqual(["alpha"]);
    expect(await fs.readdir(targetDir)).toEqual(["alpha"]);
    expect(await fs.realpath(path.join(targetDir, "alpha"))).toBe(await fs.realpath(entries[0]!.source));
    expect(await fs.readFile(path.join(targetDir, "alpha", "SKILL.md"), "utf8")).toBe("# alpha\n");
  });

  it("still creates the directory when nothing is desired", async () => {
    const targetDir = path.join(root, "empty");

    expect(await linkDesiredSkills({ targetDir, entries: [], desiredKeys: [] })).toEqual([]);
    expect((await fs.stat(targetDir)).isDirectory()).toBe(true);
  });
});
