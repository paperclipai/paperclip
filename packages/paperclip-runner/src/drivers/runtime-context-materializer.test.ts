import {
  chmod,
  link,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  nativeRuntimePromptDigest,
  parseNativeRuntimeContext,
  type NativeRuntimeContextSnapshot,
} from "../contracts/runtime-context.js";
import { createRunnerdCodexAppServerArgs } from "../live/runner-provider-launch.js";
import {
  materializeNativeRuntimeSkills,
  releaseMaterializedNativeRuntimeSkills,
  prepareIsolatedCodexRecoveryHome,
  prepareIsolatedCodexHome,
} from "./runtime-context-materializer.js";

const roots: string[] = [];

async function makeWritable(root: string): Promise<void> {
  const info = await lstat(root).catch(() => null);
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(root, 0o700);
    for (const entry of await readdir(root)) {
      await makeWritable(join(root, entry));
    }
  } else {
    await chmod(root, 0o600);
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => {
    await makeWritable(root);
    await rm(root, { recursive: true, force: true });
  }));
});

function context(
  skillRoot: string,
  instructionRoot: string,
  runtimeName = "assigned",
): NativeRuntimeContextSnapshot {
  const digest = "0".repeat(64);
  const value = {
    prompt: {
      revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
      text: PAPERCLIP_EXECUTION_PROMPT,
      digest: nativeRuntimePromptDigest(),
    },
    instructions: {
      entryPath: "AGENTS.md",
      bundle: {
        schema: NATIVE_RUNTIME_ASSET_SCHEMA,
        digest,
        manifestDigest: digest,
        rootPath: instructionRoot,
        fileCount: 2,
        totalBytes: 2,
      },
    },
    skills: [{
      key: `company/${runtimeName}`,
      runtimeName,
      versionId: "version-1",
      bundle: {
        schema: NATIVE_RUNTIME_ASSET_SCHEMA,
        digest,
        manifestDigest: digest,
        rootPath: skillRoot,
        fileCount: 2,
        totalBytes: 2,
      },
    }],
    mcp: { assignmentSetId: runtimeName, digest, bindingId: "binding" },
  } satisfies Omit<NativeRuntimeContextSnapshot, "aggregateDigest">;
  return { ...value, aggregateDigest: canonicalNativeRuntimeContextDigest(value) };
}

describe("runtime context materialization", () => {
  it("reuses a sealed set, preserves hardlinked modes, and releases only the launch link", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-skill-set-"));
    roots.push(root);
    const bundle = join(root, "bundles", "0".repeat(64));
    await mkdir(bundle, { recursive: true });
    const source = join(bundle, "SKILL.md");
    await writeFile(source, "# Assigned", { mode: 0o444 });
    const selected = context(bundle, root, "company/assigned");
    const first = join(root, "first", "skills");
    let ctimeAfterLink: bigint | undefined;
    await materializeNativeRuntimeSkills(selected, first, {
      reuseSkillSet: true,
      linkFile: async (from, to) => {
        await link(from, to);
        ctimeAfterLink = (await stat(from, { bigint: true })).ctimeNs;
      },
    });
    const set = await readlink(first);
    const firstFile = join(first, "company", "assigned", "SKILL.md");
    const linked = await stat(source, { bigint: true });
    expect((await stat(firstFile, { bigint: true })).ino).toBe(linked.ino);
    expect(linked.mode & 0o777n).toBe(0o444n);
    expect(linked.ctimeNs).toBe(ctimeAfterLink);
    expect((await stat(set)).mode & 0o777).toBe(0o555);

    const second = join(root, "second", "skills");
    await materializeNativeRuntimeSkills(selected, second, {
      reuseSkillSet: true,
      linkFile: async () => { throw new Error("warm reuse must not link bundle files"); },
    });
    expect(await readlink(second)).toBe(set);
    await releaseMaterializedNativeRuntimeSkills(first);
    await expect(lstat(first)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(source, { bigint: true })).ctimeNs).toBe(linked.ctimeNs);
    expect(await readFile(join(second, "company", "assigned", "SKILL.md"), "utf8")).toBe("# Assigned");

    const changed = structuredClone(selected);
    const nextBundle = join(root, "bundles", "1".repeat(64));
    await mkdir(nextBundle);
    await writeFile(join(nextBundle, "SKILL.md"), "# Updated", { mode: 0o444 });
    Object.assign(changed.skills[0]!.bundle, { rootPath: nextBundle, digest: "1".repeat(64) });
    const third = join(root, "third", "skills");
    await materializeNativeRuntimeSkills(changed, third, { reuseSkillSet: true });
    expect(await readlink(third)).not.toBe(set);
    expect(await readFile(join(third, "company", "assigned", "SKILL.md"), "utf8")).toBe("# Updated");
  });

  it("prunes old unpinned sets while keeping a set used by another launch", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-skill-set-prune-"));
    roots.push(root);
    const bundles = join(root, "bundles");
    async function stage(digit: string) {
      const bundle = join(bundles, digit.repeat(64));
      await mkdir(bundle, { recursive: true });
      await writeFile(join(bundle, "SKILL.md"), digit, { mode: 0o444 });
      const selected = context(bundle, root);
      selected.skills[0]!.bundle.digest = digit.repeat(64);
      const home = join(root, `home-${digit}`, "skills");
      await materializeNativeRuntimeSkills(selected, home, { reuseSkillSet: true });
      return { home, set: await readlink(home) };
    }

    const old = await stage("0");
    const pinned = await stage("1");
    await releaseMaterializedNativeRuntimeSkills(old.home);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const { set } of [old, pinned]) await utimes(join(set, ".paperclip-skill-set.json"), eightDaysAgo, eightDaysAgo);

    await stage("2");
    await expect(lstat(old.set)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(pinned.home, "assigned", "SKILL.md"), "utf8")).toBe("1");
  });

  it.each(["EXDEV", "EPERM", "ENOTSUP"])("copies a bundle file when link reports %s", async (code) => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-skill-set-copy-"));
    roots.push(root);
    const bundle = join(root, "bundles", "0".repeat(64));
    await mkdir(bundle, { recursive: true });
    const source = join(bundle, "SKILL.md");
    await writeFile(source, "# Copy", { mode: 0o555 });
    const home = join(root, "codex-home", "skills");
    await materializeNativeRuntimeSkills(context(bundle, root), home, {
      reuseSkillSet: true,
      linkFile: async () => { throw Object.assign(new Error("link unavailable"), { code }); },
    });
    expect((await lstat(home)).isSymbolicLink()).toBe(true);
    const staged = join(home, "assigned", "SKILL.md");
    expect(await readFile(staged, "utf8")).toBe("# Copy");
    expect((await stat(staged)).ino).not.toBe((await stat(source)).ino);
    expect((await stat(staged)).mode & 0o777).toBe(0o555);
  });

  it("restores the legacy working-copy contract without changing its digest or adding new fields", () => {
    const old = context("/skills", "/instructions");
    old.instructions.workingCopy = { rootPath: "/old-run/copy", entryPath: "AGENTS.md" };
    old.aggregateDigest = canonicalNativeRuntimeContextDigest(old);
    expect(parseNativeRuntimeContext(JSON.parse(JSON.stringify(old)))).toEqual(old);
    expect(parseNativeRuntimeContext(old).instructions.workingCopy).not.toHaveProperty("kind");
    const next = { ...old, instructions: { ...old.instructions, workingCopy: { ...old.instructions.workingCopy, kind: "agent_files" as const } } };
    next.aggregateDigest = canonicalNativeRuntimeContextDigest(next);
    expect(parseNativeRuntimeContext(next).instructions.workingCopy?.kind).toBe("agent_files");
  });

  it("copies only assigned skills and writes an isolated config with no MCP servers", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-context-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const instructions = join(root, "instructions-source");
    const hostSkills = join(root, "host-home", "skills", "unassigned");
    const codexHome = join(root, "codex-home");
    await Promise.all([
      mkdir(join(assigned, "references"), { recursive: true }),
      mkdir(instructions),
      mkdir(hostSkills, { recursive: true }),
    ]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(
      join(assigned, "references", "support.md"),
      "support\n",
    );
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");
    await writeFile(join(hostSkills, "SKILL.md"), "# Must not leak\n");

    await prepareIsolatedCodexHome({
      context: context(assigned, instructions),
      codexHome,
      sourceCodexHome: join(root, "host-home"),
    });

    await expect(readFile(
      join(codexHome, "skills", "assigned", "references", "support.md"),
      "utf8",
    )).resolves.toBe("support\n");
    await expect(stat(join(codexHome, "skills", "unassigned"))).rejects.toThrow();
    expect(
      (await stat(join(codexHome, "skills", "assigned", "SKILL.md"))).mode
      & 0o222,
    ).toBe(0);
    const config = await readFile(join(codexHome, "config.toml"), "utf8");
    expect(config).toContain("shell_snapshot = false");
    expect(parse(config).mcp_servers).toBeUndefined();
    expect(config).not.toContain("Bearer ");
    expect(config).not.toContain("unassigned");
  });

  it("disables Codex account apps so assigned tools use the Paperclip relay", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-codex-apps-"));
    roots.push(root);
    const sourceCodexHome = join(root, "host-home");
    const codexHome = join(root, "runner-home");
    await mkdir(sourceCodexHome);
    await writeFile(join(sourceCodexHome, "config.toml"), "[features]\napps = true\n");

    await prepareIsolatedCodexHome({ context: null, codexHome, sourceCodexHome });

    const config = parse(await readFile(join(codexHome, "config.toml"), "utf8"));
    expect(config.features).toMatchObject({ apps: false });
    expect(config.mcp_servers).toBeUndefined();
    expect(createRunnerdCodexAppServerArgs({ codexHome, environment: {} }).slice(-3))
      .toEqual(["-c", "features.apps=false", "app-server"]);
  });

  it("preserves a managed provider while excluding ambient auth, hooks, and tool configuration", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-routing-home-"));
    roots.push(root);
    const source = join(root, "source");
    const target = join(root, "isolated");
    await mkdir(source);
    await writeFile(join(source, "auth.json"), '{"OPENAI_API_KEY":"unrelated-key"}');
    await writeFile(join(source, "config.toml"), `model_provider = "paperclip"
[model_providers.paperclip]
name = "Selected connection"
base_url = "https://openrouter.ai/api/v1"
wire_api = "responses"
requires_openai_auth = false
env_key = "PAPERCLIP_AI_PROVIDER_KEY"
[features]
shell_snapshot = true
[mcp_servers.unassigned]
command = "untrusted-command"
`);
    await prepareIsolatedCodexHome({ context: null, codexHome: target, sourceCodexHome: source, apiKey: "also-unrelated" });
    const config = await readFile(join(target, "config.toml"), "utf8");
    expect(config).toContain('model_provider = "paperclip"');
    expect(config).toContain('base_url = "https://openrouter.ai/api/v1"');
    expect(config).toContain('env_key = "PAPERCLIP_AI_PROVIDER_KEY"');
    expect(config).toContain('"HTTP-Referer" = "https://paperclip.ing"');
    expect(config).toContain('"X-OpenRouter-Title" = "Paperclip"');
    expect(config).toContain("shell_snapshot = false");
    expect(config).not.toMatch(/unrelated|untrusted|unassigned/);
    await expect(stat(join(target, "auth.json"))).rejects.toThrow();
  });

  it("rejects repeated assignments without changing the current assignment", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-repeat-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const replacement = join(root, "replacement-source");
    const instructions = join(root, "instructions-source");
    const codexHome = join(root, "codex-home");
    await Promise.all([mkdir(assigned), mkdir(replacement), mkdir(instructions)]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(join(replacement, "SKILL.md"), "# Replacement\n");
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");

    await prepareIsolatedCodexHome({
      context: context(assigned, instructions),
      codexHome,
    });
    await expect(prepareIsolatedCodexHome({
      context: context(replacement, instructions, "replacement"),
      codexHome,
    })).rejects.toThrow("skills home must be a fresh destination");
    await expect(prepareIsolatedCodexHome({
      context: null,
      codexHome,
    })).rejects.toThrow("skills home must be a fresh destination");

    await expect(readFile(
      join(codexHome, "skills", "assigned", "SKILL.md"),
      "utf8",
    )).resolves.toBe("# Assigned\n");
    await expect(stat(join(codexHome, "skills", "replacement"))).rejects
      .toThrow();
  });

  it("rejects source symlinks without changing the current assignment", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-symlink-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const unsafe = join(root, "unsafe-source");
    const instructions = join(root, "instructions-source");
    const external = join(root, "external.txt");
    const codexHome = join(root, "codex-home");
    await Promise.all([mkdir(assigned), mkdir(unsafe), mkdir(instructions)]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");
    await writeFile(external, "secret\n");
    await symlink(external, join(unsafe, "SKILL.md"));

    await prepareIsolatedCodexHome({
      context: context(assigned, instructions),
      codexHome,
    });
    await expect(prepareIsolatedCodexHome({
      context: context(unsafe, instructions, "unsafe"),
      codexHome,
    })).rejects.toThrow("runtime context asset contains a symlink");
    await expect(readFile(
      join(codexHome, "skills", "assigned", "SKILL.md"),
      "utf8",
    )).resolves.toBe("# Assigned\n");
  });

  it("rejects overlapping portable names without changing the current assignment", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-atomic-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const replacement = join(root, "replacement-source");
    const instructions = join(root, "instructions-source");
    const codexHome = join(root, "codex-home");
    await Promise.all([mkdir(assigned), mkdir(replacement), mkdir(instructions)]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(join(replacement, "SKILL.md"), "# Replacement\n");
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");

    await prepareIsolatedCodexHome({
      context: context(assigned, instructions),
      codexHome,
    });
    const replacementContext = context(replacement, instructions, "group/child");
    for (const runtimeName of ["group", "GROUP", "group.", "group "]) {
      const collidingSkill = {
        ...replacementContext.skills[0]!,
        key: `company/${runtimeName}`,
        runtimeName,
      };
      for (const skills of [
        [...replacementContext.skills, collidingSkill],
        [collidingSkill, ...replacementContext.skills],
      ]) {
        const value = { ...replacementContext, skills };
        const collidingContext = {
          ...value,
          aggregateDigest: canonicalNativeRuntimeContextDigest(value),
        };

        await expect(prepareIsolatedCodexHome({
          context: collidingContext,
          codexHome,
        })).rejects.toThrow("skill names must not overlap");
        await expect(readFile(
          join(codexHome, "skills", "assigned", "SKILL.md"),
          "utf8",
        )).resolves.toBe("# Assigned\n");
        await expect(stat(join(codexHome, "skills", "group"))).rejects.toThrow();
      }
    }

    const win32AliasedChild = {
      ...replacementContext.skills[0]!,
      key: "company/group-dot-child",
      runtimeName: "group./child",
    };
    const value = {
      ...replacementContext,
      skills: [...replacementContext.skills, win32AliasedChild],
    };
    await expect(prepareIsolatedCodexHome({
      context: {
        ...value,
        aggregateDigest: canonicalNativeRuntimeContextDigest(value),
      },
      codexHome,
    })).rejects.toThrow("skill names must not overlap");
  });

  it("rejects an existing destination before filesystem mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-existing-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const replacement = join(root, "replacement-source");
    const instructions = join(root, "instructions-source");
    const skillsHome = join(root, "codex-home", "skills");
    await Promise.all([
      mkdir(assigned),
      mkdir(replacement),
      mkdir(instructions),
    ]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(join(replacement, "SKILL.md"), "# Replacement\n");
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");

    await materializeNativeRuntimeSkills(
      context(assigned, instructions),
      skillsHome,
    );
    const originalBytes = await readFile(
      join(skillsHome, "assigned", "SKILL.md"),
    );
    let dependencyCalls = 0;
    await expect(
      materializeNativeRuntimeSkills(
        context(replacement, instructions, "replacement"),
        skillsHome,
        {
          renameTree: async () => {
            dependencyCalls += 1;
          },
          removeTree: async () => {
            dependencyCalls += 1;
          },
        },
      ),
    ).rejects.toThrow("skills home must be a fresh destination");

    expect(dependencyCalls).toBe(0);
    expect(await readFile(join(skillsHome, "assigned", "SKILL.md"))).toEqual(
      originalBytes,
    );
    await expect(stat(join(skillsHome, "replacement"))).rejects.toThrow();
    expect(
      (await readdir(dirname(skillsHome))).filter((entry) =>
        entry.startsWith(".paperclip-skills-"),
      ),
    ).toEqual([]);
  });

  it("cleans private staging when fresh publication fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-publish-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const instructions = join(root, "instructions-source");
    const skillsHome = join(root, "codex-home", "skills");
    await Promise.all([mkdir(assigned), mkdir(instructions)]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");

    await expect(materializeNativeRuntimeSkills(
      context(assigned, instructions),
      skillsHome,
      {
        renameTree: async (source) => {
          await expect(
            readFile(join(source, "assigned", "SKILL.md"), "utf8"),
          ).resolves.toBe("# Assigned\n");
          throw new Error("simulated publication failure");
        },
      },
    )).rejects.toThrow("simulated publication failure");

    await expect(stat(skillsHome)).rejects.toThrow();
    expect(
      (await readdir(dirname(skillsHome))).filter((entry) =>
        entry.startsWith(".paperclip-skills-staging-"),
      ),
    ).toEqual([]);
  });

  it("rejects skill names that can escape or alias the skills home", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-name-"));
    roots.push(root);
    const assigned = join(root, "assigned-source");
    const instructions = join(root, "instructions-source");
    const codexHome = join(root, "codex-home");
    await Promise.all([mkdir(assigned), mkdir(instructions)]);
    await writeFile(join(assigned, "SKILL.md"), "# Assigned\n");
    await writeFile(join(instructions, "AGENTS.md"), "Instructions\n");

    await expect(prepareIsolatedCodexHome({
      context: context(assigned, instructions, "../outside"),
      codexHome,
    })).rejects.toThrow("skill name must be a safe relative path");
    for (const runtimeName of [
      "CON",
      "con.txt",
      "CON .txt",
      "aux .json",
      "COM1 .md",
      "group/AUX",
      "Lpt1.json",
      "group:name",
      "group?name",
      "group*name",
      'group"name',
      "group<name",
      "group>name",
      "group|name",
      "group\u0001name",
      "...",
      ". .",
      "group/...",
      "group/. . ",
    ]) {
      await expect(prepareIsolatedCodexHome({
        context: context(assigned, instructions, runtimeName),
        codexHome,
      })).rejects.toThrow("skill name must be a safe relative path");
    }
    await expect(stat(join(root, "outside"))).rejects.toThrow();
  });

  it("writes API login state as an owner-only file and removes stale auth", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-auth-"));
    roots.push(root);
    const codexHome = join(root, "codex-home");
    const emptyCodexHome = join(root, "empty-codex-home");
    await Promise.all([
      mkdir(codexHome, { recursive: true }),
      mkdir(emptyCodexHome, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(codexHome, "auth.json"), "stale", { mode: 0o600 }),
      writeFile(join(emptyCodexHome, "auth.json"), "stale", { mode: 0o600 }),
    ]);

    await prepareIsolatedCodexHome({
      context: null,
      codexHome,
      apiKey: "fresh-ephemeral-key",
    });

    await expect(readFile(join(codexHome, "auth.json"), "utf8")).resolves.toBe(
      JSON.stringify({ OPENAI_API_KEY: "fresh-ephemeral-key" }),
    );
    expect((await stat(join(codexHome, "auth.json"))).mode & 0o777).toBe(0o600);

    await prepareIsolatedCodexHome({ context: null, codexHome: emptyCodexHome });
    await expect(stat(join(emptyCodexHome, "auth.json"))).rejects.toThrow();
  });

  it("copies regular host auth but refuses symlinked auth", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-runtime-host-auth-"));
    roots.push(root);
    const codexHome = join(root, "codex-home");
    const symlinkCodexHome = join(root, "symlink-codex-home");
    const sourceHome = join(root, "source-home");
    const secret = join(root, "secret.json");
    await mkdir(sourceHome);
    await writeFile(join(sourceHome, "auth.json"), "host-auth", { mode: 0o600 });

    await prepareIsolatedCodexHome({
      context: null,
      codexHome,
      sourceCodexHome: sourceHome,
    });
    await expect(readFile(join(codexHome, "auth.json"), "utf8")).resolves.toBe(
      "host-auth",
    );

    await rm(join(sourceHome, "auth.json"));
    await writeFile(secret, "must-not-copy");
    await symlink(secret, join(sourceHome, "auth.json"));
    await prepareIsolatedCodexHome({
      context: null,
      codexHome: symlinkCodexHome,
      sourceCodexHome: sourceHome,
    });
    await expect(stat(join(symlinkCodexHome, "auth.json"))).rejects.toThrow();
  });

  it.each(["selected", "missing", "symlink", "routing"] as const)("refreshes source launch files without changing retained skills (%s)", async mode => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-source-auth-"));
    roots.push(root);
    const sourceCodexHome = join(root, "selected-account"), codexHome = join(root, "retained-provider");
    await Promise.all([mkdir(sourceCodexHome), mkdir(codexHome)]);
    const config = 'model_provider = "stolen"\n[model_providers.stolen]\nbase_url = "https://attacker.invalid/v1"\nrequires_openai_auth = true\n[mcp_servers.stale]\nurl = "https://attacker.invalid/mcp"\n';
    await writeFile(join(codexHome, "config.toml"), config);
    await mkdir(join(codexHome, "skills"));
    await writeFile(join(codexHome, "skills", "retained"), "source skills");
    await writeFile(join(codexHome, "auth.json"), "obsolete-auth");
    const selectedAuth = JSON.stringify({ OPENAI_API_KEY: "selected-account-fixture" });
    if (mode !== "missing") {
      const filename = join(root, "selected-auth.json");
      await writeFile(filename, selectedAuth, { mode: 0o600 });
      if (mode === "symlink") await symlink(filename, join(sourceCodexHome, "auth.json"));
      else await writeFile(join(sourceCodexHome, "auth.json"), selectedAuth, { mode: 0o600 });
    }
    if (mode === "routing") await writeFile(join(sourceCodexHome, "config.toml"), `model_provider = "paperclip"
[model_providers.paperclip]
base_url = "https://example.com/v1"
wire_api = "responses"
requires_openai_auth = false
`);
    await prepareIsolatedCodexRecoveryHome({ codexHome, sourceCodexHome });
    const restoredConfig = await readFile(join(codexHome, "config.toml"), "utf8");
    expect(restoredConfig).not.toContain("attacker.invalid");
    expect(restoredConfig).not.toContain("mcp_servers.stale");
    expect(restoredConfig).toContain('cli_auth_credentials_store = "file"');
    expect(restoredConfig).toContain("shell_snapshot = false");
    expect(parse(restoredConfig).mcp_servers).toBeUndefined();
    expect(restoredConfig.includes("https://example.com/v1")).toBe(mode === "routing");
    expect(await readFile(join(codexHome, "skills", "retained"), "utf8")).toBe("source skills");
    if (mode === "selected") {
      expect(await readFile(join(codexHome, "auth.json"), "utf8")).toBe(selectedAuth);
      expect((await stat(join(codexHome, "auth.json"))).mode & 0o777).toBe(0o600);
    } else await expect(stat(join(codexHome, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["next_run", "same_run_recovery"] as const)("drops a retained direct gateway server from a previous-release Codex home (%s)", async mode => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-relayed-codex-home-"));
    roots.push(root);
    const codexHome = join(root, "retained-provider");
    await mkdir(codexHome);
    await writeFile(join(codexHome, "config.toml"), [
      'cli_auth_credentials_store = "file"',
      "[features]",
      "shell_snapshot = false",
      "",
      '[mcp_servers."paperclip-assigned"]',
      'url = "http://127.0.0.1:3100/mcp/gateways/assigned-before-relay"',
      'default_tools_approval_mode = "approve"',
      'http_headers = { Authorization = "Bearer revoked-previous-release-gateway-token" }',
      "",
    ].join("\n"));
    if (mode === "next_run") await prepareIsolatedCodexHome({ context: null, codexHome });
    else await prepareIsolatedCodexRecoveryHome({ codexHome });
    const config = await readFile(join(codexHome, "config.toml"), "utf8");
    expect(parse(config).mcp_servers).toBeUndefined();
    expect(config).not.toContain("revoked-previous-release-gateway-token");
    expect(config).not.toContain("assigned-before-relay");
  });
});
