import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listCopilotSkills, readCopilotSkills, syncCopilotSkills } from "./skills.js";

describe("copilot skills", () => {
  let root: string;
  let config: Record<string, unknown>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-copilot-skills-test-"));
    const source = path.join(root, "sources", "release-notes");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "---\nname: release-notes\n---\n");
    const copilotHome = path.join(root, "copilot-home");
    await fs.mkdir(path.join(copilotHome, "skills", "my-own-skill"), { recursive: true });
    config = {
      env: { COPILOT_HOME: copilotHome },
      paperclipRuntimeSkills: [{ key: "acme/release-notes", runtimeName: "release-notes", source }],
      paperclipSkillSync: { desiredSkills: ["acme/release-notes"] },
    };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("reads the offered and desired skills from the server-injected runtime skills", async () => {
    const { entries, desiredKeys } = await readCopilotSkills(config);

    expect(entries.map((entry) => entry.key)).toEqual(["acme/release-notes"]);
    expect(desiredKeys).toContain("acme/release-notes");
  });

  it("reports desired skills as delivered per run and lists the user's own skills as external", async () => {
    const snapshot = await listCopilotSkills({ agentId: "a", companyId: "c", adapterType: "copilot_local", config });

    expect(snapshot).toMatchObject({ adapterType: "copilot_local", supported: true, mode: "ephemeral" });
    const managed = snapshot.entries.find((entry) => entry.key === "acme/release-notes");
    expect(managed).toMatchObject({ state: "configured", desired: true, managed: true });
    expect(managed?.detail).toContain("COPILOT_SKILLS_DIRS");
    const external = snapshot.entries.find((entry) => entry.key === "my-own-skill");
    expect(external).toMatchObject({ state: "external", managed: false, readOnly: true });
  });

  it("does not install anything when syncing", async () => {
    const snapshot = await syncCopilotSkills(
      { agentId: "a", companyId: "c", adapterType: "copilot_local", config },
      ["acme/release-notes"],
    );

    expect(snapshot.entries.find((entry) => entry.key === "acme/release-notes")?.state).toBe("configured");
    expect(await fs.readdir(path.join(root, "copilot-home", "skills"))).toEqual(["my-own-skill"]);
  });
});
