import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readRuntimeSkills, splitSkillMarkdown } from "./skills.js";

describe("openhands skills", () => {
  it("reads plain, quoted, folded, and literal descriptions", () => {
    expect(splitSkillMarkdown("---\ndescription: Plain text\n---\nBody").description).toBe("Plain text");
    expect(splitSkillMarkdown("---\ndescription: 'Quoted text'\n---\nBody").description).toBe("Quoted text");
    expect(
      splitSkillMarkdown("---\nname: x\ndescription: >\n  First line\n  second line\nversion: 1\n---\nBody"),
    ).toEqual({ description: "First line second line", body: "Body" });
    expect(splitSkillMarkdown("---\ndescription: |-\n  Line one\n  Line two\n---\nBody").description).toBe(
      "Line one\nLine two",
    );
    expect(splitSkillMarkdown("No front matter").description).toBeNull();
  });

  it("skips SKILL.md-only skills, hidden files and dependency folders", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openhands-skill-files-"));
    const plain = path.join(root, "plain");
    const tools = path.join(root, "tools");
    await fs.mkdir(plain);
    await fs.mkdir(path.join(tools, "node_modules", "dep"), { recursive: true });
    await fs.mkdir(path.join(tools, "references"));
    await fs.writeFile(path.join(plain, "SKILL.md"), "Plain skill.\n");
    await fs.writeFile(path.join(tools, "SKILL.md"), "Tools skill.\n");
    await fs.writeFile(path.join(tools, ".env"), "SECRET=1\n");
    await fs.writeFile(path.join(tools, "node_modules", "dep", "index.js"), "x\n");
    await fs.writeFile(path.join(tools, "references", "guide.md"), "Guide\n");
    const result = await readRuntimeSkills(
      {
        paperclipRuntimeSkills: [
          { key: "acme/plain", runtimeName: "plain", source: plain },
          { key: "acme/tools", runtimeName: "tools", source: tools },
        ],
        paperclipSkillSync: { desiredSkills: ["acme/plain", "acme/tools"] },
      },
      { remoteRoot: "/tmp/paperclip-skills/agent" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const source = result.skills[1]!.source!;
    expect(result.skills[0]!.source).toBeUndefined();
    expect(source).toMatch(/^\/tmp\/paperclip-skills\/agent\/tools-[0-9a-f]{16}\/SKILL\.md$/);
    const dir = path.posix.dirname(source);
    expect(result.uploads.map((upload) => upload.remotePath)).toEqual([`${dir}/SKILL.md`, `${dir}/references/guide.md`]);
  });

  it("refuses skills with too many supporting files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openhands-skill-many-"));
    const big = path.join(root, "big");
    await fs.mkdir(path.join(big, "assets"), { recursive: true });
    await fs.writeFile(path.join(big, "SKILL.md"), "Big skill.\n");
    await Promise.all(
      Array.from({ length: 201 }, (_, index) => fs.writeFile(path.join(big, "assets", `file-${index}.txt`), "x")),
    );
    const result = await readRuntimeSkills(
      {
        paperclipRuntimeSkills: [{ key: "acme/big", runtimeName: "big", source: big }],
        paperclipSkillSync: { desiredSkills: ["acme/big"] },
      },
      { remoteRoot: "/tmp/paperclip-skills/agent" },
    );
    expect(result).toMatchObject({ ok: false });
  });
});
