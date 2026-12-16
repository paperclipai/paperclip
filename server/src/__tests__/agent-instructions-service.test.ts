import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";

type TestAgent = {
  id: string;
  companyId: string;
  name: string;
  adapterConfig: Record<string, unknown>;
};

async function makeTempDir(prefix: string) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

function makeAgent(adapterConfig: Record<string, unknown>): TestAgent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Agent 1",
    adapterConfig,
  };
}

describe("agent instructions service", () => {
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const cleanupDirs = new Set<string>();

  beforeEach(async () => {
    const home = await makeTempDir("agent-instructions-test-home-");
    cleanupDirs.add(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "instructions-service-test";
  });

  afterEach(async () => {
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    if (originalPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;

    await Promise.all([...cleanupDirs].map(async (dir) => {
      await fs.rm(dir, { recursive: true, force: true });
      cleanupDirs.delete(dir);
    }));
  });

  it.each(["./AGENTS.md", "notes/../AGENTS.md", "notes\\..\\AGENTS.md", "../invalid"])("reads legacy entry configuration %s without breaking the bundle", async (entry) => {
    const root = await makeTempDir("legacy-entry-"); cleanupDirs.add(root);
    await fs.writeFile(path.join(root, "AGENTS.md"), "legacy instructions");
    const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: root, instructionsEntryFile: entry });
    const svc = agentInstructionsService();
    const bundle = await svc.getBundle(agent);
    expect(bundle.entryFile).toBe("AGENTS.md");
    expect((await svc.readFile(agent, bundle.entryFile)).content).toBe("legacy instructions");
    if (entry === "../invalid") expect(bundle.warnings.length).toBeGreaterThan(0);
  });

  it("records creation on new unversioned supporting files, then modification on updates", async () => {
    const root = await makeTempDir("external-new-file-"); cleanupDirs.add(root);
    await fs.writeFile(path.join(root, "AGENTS.md"), "instructions");
    const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: root });
    const svc = agentInstructionsService();
    const first = await svc.writeFile(agent, "NOTES.md", "first");
    expect(Number.isFinite(Date.parse(first.file.createdAt!))).toBe(true);
    expect(first.file.updatedAt).toBeUndefined();
    const second = await svc.writeFile(agent, "NOTES.md", "second");
    expect(second.file.createdAt).toBeUndefined();
    expect(Number.isFinite(Date.parse(second.file.updatedAt!))).toBe(true);
  });

  it("returns actual modification dates without inventing creation dates", async () => {
    const root = await makeTempDir("external-file-dates-"); cleanupDirs.add(root);
    const filename = path.join(root, "AGENTS.md");
    await fs.writeFile(filename, "instructions");
    const updated = new Date("2026-10-01T12:00:00.000Z");
    await fs.utimes(filename, updated, updated);
    const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: root });
    const svc = agentInstructionsService();
    const file = await svc.readFile(agent, "AGENTS.md");
    expect(file.updatedAt).toBe(updated.toISOString());
    expect(file.createdAt).toBeUndefined();
    expect((await svc.getBundle(agent)).files[0]?.updatedAt).toBe(updated.toISOString());
  });

  it("lists external bundles containing large binary assets", async () => {
    const root = await makeTempDir("external-large-assets-"); cleanupDirs.add(root);
    await fs.writeFile(path.join(root, "AGENTS.md"), "external instructions");
    const asset = await fs.open(path.join(root, "large.bin"), "w");
    try { await asset.truncate(17 * 1024 * 1024); } finally { await asset.close(); }
    const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: root });
    const svc = agentInstructionsService();
    const bundle = await svc.getBundle(agent);
    expect(bundle.files).toContainEqual(expect.objectContaining({ path: "large.bin", binary: true, editable: false }));
    expect((await svc.readFile(agent, "AGENTS.md")).content).toBe("external instructions");
  });

  it("rejects reserved paths while initializing an unconfigured managed bundle", async () => {
    const root = await makeTempDir("unconfigured-reserved-path-"); cleanupDirs.add(root);
    process.env.PAPERCLIP_HOME = root;
    const svc = agentInstructionsService();
    await expect(svc.writeFile(makeAgent({}), ".paperclip-runtime/state", "invalid")).rejects.toMatchObject({ status: 422 });
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("copies the existing bundle into the managed root when switching to managed mode", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-home-");
    const externalRoot = await makeTempDir("paperclip-agent-instructions-external-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(externalRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    await fs.writeFile(path.join(externalRoot, "AGENTS.md"), "# External Agent\n", "utf8");
    await fs.mkdir(path.join(externalRoot, "docs"), { recursive: true });
    await fs.writeFile(path.join(externalRoot, "docs", "TOOLS.md"), "## Tools\n", "utf8");

    const agent = makeAgent({
      instructionsBundleMode: "external",
      instructionsRootPath: externalRoot,
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: path.join(externalRoot, "AGENTS.md"),
    });
    const select = () => ({ from: () => ({ where: () => Object.assign(Promise.resolve([]), { for: async () => [agent] }) }) });
    const svc = agentInstructionsService({ select,
      transaction: async (run: (tx: { select: typeof select }) => Promise<unknown>) => run({ select }),
    } as never);

    const result = await svc.updateBundle(agent, { mode: "managed" });

    expect(result.bundle.mode).toBe("managed");
    expect(result.bundle.managedRootPath).toBe(
      path.join(
        paperclipHome,
        "instances",
        "test-instance",
        "companies",
        "company-1",
        "agents",
        "agent-1",
        "instructions",
      ),
    );
    expect(result.bundle.files.map((file) => file.path)).toEqual(["AGENTS.md", "docs/TOOLS.md"]);
    await expect(fs.readFile(path.join(result.bundle.managedRootPath, "AGENTS.md"), "utf8")).resolves.toBe("# External Agent\n");
    await expect(fs.readFile(path.join(result.bundle.managedRootPath, "docs", "TOOLS.md"), "utf8")).resolves.toBe("## Tools\n");
  });

  it("refuses external bundles by effective mode and never touches the external root when the managed sandbox is required", async () => {
    const externalRoot = await makeTempDir("paperclip-agent-instructions-floor-");
    cleanupDirs.add(externalRoot);
    const svc = agentInstructionsService();
    const restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try {
      await expect(
        svc.updateBundle(makeAgent({ instructionsBundleMode: "managed" }), { mode: "external", rootPath: externalRoot, entryFile: "AGENTS.md" }),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        svc.updateBundle(
          makeAgent({ instructionsBundleMode: "external", instructionsRootPath: externalRoot, instructionsEntryFile: "AGENTS.md" }),
          { rootPath: externalRoot },
        ),
      ).rejects.toMatchObject({ status: 422 });
      expect(await fs.readdir(externalRoot)).toEqual([]);
    } finally { restoreFloor(); }
  });

  describe("outside instruction storage on a restricted instance", () => {
    const marker = "OUTSIDE-HOST-INSTRUCTION-MARKER-7F3A2B";
    let restoreFloor: () => void;
    beforeEach(() => { restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) }); });
    afterEach(() => restoreFloor());
    const companyRoot = () => path.join(process.env.PAPERCLIP_HOME!, "instances", "instructions-service-test", "companies", "company-1");

    it("hides a pre-saved outside root, refuses writes and deletes, and never touches the folder", async () => {
      const externalRoot = await makeTempDir("paperclip-outside-instructions-");
      cleanupDirs.add(externalRoot);
      await fs.writeFile(path.join(externalRoot, "AGENTS.md"), marker, "utf8");
      const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: externalRoot, instructionsEntryFile: "AGENTS.md" });
      const svc = agentInstructionsService();

      const bundle = await svc.getBundle(agent);
      expect(bundle.rootPath).toBeNull();
      expect(bundle.files).toEqual([]);
      expect(bundle.editable).toBe(false);
      expect(bundle.warnings.length).toBeGreaterThan(0);
      expect(JSON.stringify(bundle)).not.toContain(marker);
      expect(JSON.stringify(bundle)).not.toContain(externalRoot);

      await expect(svc.readFile(agent, "AGENTS.md")).rejects.toMatchObject({ status: 404 });
      await expect(svc.getBundleLocation(agent)).resolves.toMatchObject({ rootPath: null });
      expect(JSON.stringify(await svc.exportFiles(agent))).not.toContain(marker);
      await expect(svc.writeFile(agent, "notes.md", "x")).rejects.toMatchObject({ status: 422 });
      await expect(svc.deleteFile(agent, "notes.md")).rejects.toMatchObject({ status: 422 });

      expect(await fs.readdir(externalRoot)).toEqual(["AGENTS.md"]);
      expect(await fs.readFile(path.join(externalRoot, "AGENTS.md"), "utf8")).toBe(marker);
    });

    it("never reads a saved outside instructionsFilePath on export, absolute or relative to cwd", async () => {
      const externalRoot = await makeTempDir("paperclip-outside-file-");
      cleanupDirs.add(externalRoot);
      await fs.writeFile(path.join(externalRoot, "AGENTS.md"), marker, "utf8");
      const svc = agentInstructionsService();

      const absolute = makeAgent({ instructionsFilePath: path.join(externalRoot, "AGENTS.md") });
      const absoluteExport = await svc.exportFiles(absolute);
      expect(JSON.stringify(absoluteExport)).not.toContain(marker);
      expect(JSON.stringify(absoluteExport)).not.toContain(externalRoot);
      expect(JSON.stringify(await svc.exportFiles(absolute, { rejectSymlinks: true }))).not.toContain(marker);

      const relative = makeAgent({ instructionsFilePath: "AGENTS.md", cwd: externalRoot });
      expect(JSON.stringify(await svc.exportFiles(relative))).not.toContain(marker);

      expect(await fs.readFile(path.join(externalRoot, "AGENTS.md"), "utf8")).toBe(marker);
    });

    it("blocks a company-folder symlink that escapes to the outside", async () => {
      const outside = await makeTempDir("paperclip-outside-symlink-target-");
      cleanupDirs.add(outside);
      await fs.writeFile(path.join(outside, "AGENTS.md"), marker, "utf8");
      await fs.mkdir(companyRoot(), { recursive: true });
      const escape = path.join(companyRoot(), "escape");
      await fs.symlink(outside, escape);
      const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: escape, instructionsEntryFile: "AGENTS.md" });
      const bundle = await agentInstructionsService().getBundle(agent);
      expect(bundle.rootPath).toBeNull();
      expect(JSON.stringify(bundle)).not.toContain(marker);
    });

    it("blocks a not-yet-created child under a company-folder symlink that escapes outside", async () => {
      const outside = await makeTempDir("paperclip-outside-symlink-missing-");
      cleanupDirs.add(outside);
      await fs.writeFile(path.join(outside, "AGENTS.md"), marker, "utf8");
      await fs.mkdir(companyRoot(), { recursive: true });
      const escape = path.join(companyRoot(), "escape-missing");
      await fs.symlink(outside, escape);
      const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: path.join(escape, "nested"), instructionsEntryFile: "AGENTS.md" });
      const bundle = await agentInstructionsService().getBundle(agent);
      expect(bundle.rootPath).toBeNull();
      expect(JSON.stringify(bundle)).not.toContain(marker);
    });

    it("never follows a company-folder file symlink used as the instruction entry on export", async () => {
      const outside = await makeTempDir("paperclip-outside-file-symlink-");
      cleanupDirs.add(outside);
      await fs.writeFile(path.join(outside, "secret.md"), marker, "utf8");
      await fs.mkdir(companyRoot(), { recursive: true });
      const entryLink = path.join(companyRoot(), "entry-link.md");
      await fs.symlink(path.join(outside, "secret.md"), entryLink);
      const absolute = makeAgent({ instructionsFilePath: entryLink });
      expect(JSON.stringify(await agentInstructionsService().exportFiles(absolute))).not.toContain(marker);
      const relative = makeAgent({ instructionsFilePath: "entry-link.md", cwd: companyRoot() });
      expect(JSON.stringify(await agentInstructionsService().exportFiles(relative))).not.toContain(marker);
      expect(await fs.readFile(path.join(outside, "secret.md"), "utf8")).toBe(marker);
    });

    it("refuses a dangling company-folder instruction symlink instead of treating it as missing", async () => {
      await fs.mkdir(companyRoot(), { recursive: true });
      const dangling = path.join(companyRoot(), "dangling");
      await fs.symlink(path.join(companyRoot(), "nowhere", "target"), dangling);
      const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: dangling, instructionsEntryFile: "AGENTS.md" });
      const bundle = await agentInstructionsService().getBundle(agent);
      expect(bundle.rootPath).toBeNull();
    });

    it("keeps a root inside the company's own folder readable and writable", async () => {
      const root = path.join(companyRoot(), "shared-instructions");
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(root, "AGENTS.md"), "company instructions", "utf8");
      const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: root, instructionsEntryFile: "AGENTS.md" });
      const svc = agentInstructionsService();
      expect((await svc.getBundle(agent)).rootPath).toBe(root);
      expect((await svc.readFile(agent, "AGENTS.md")).content).toBe("company instructions");
      await svc.writeFile(agent, "notes.md", "ok");
      expect(await fs.readFile(path.join(root, "notes.md"), "utf8")).toBe("ok");
    });
  });

  it("still exports a linked instructions file when the instance is unrestricted", async () => {
    const folder = await makeTempDir("paperclip-linked-entry-");
    cleanupDirs.add(folder);
    const source = await makeTempDir("paperclip-linked-source-");
    cleanupDirs.add(source);
    await fs.writeFile(path.join(source, "source.md"), "linked instructions", "utf8");
    await fs.symlink(path.join(source, "source.md"), path.join(folder, "AGENTS.md"));
    const exported = await agentInstructionsService().exportFiles(makeAgent({ instructionsFilePath: path.join(folder, "AGENTS.md") }));
    expect(exported.files).toEqual({ "AGENTS.md": "linked instructions" });
  });

  it.each([true, false])("never writes a managed entry through a link to another file (target exists: %s)", async (exists) => {
    const folder = await makeTempDir("paperclip-entry-target-");
    cleanupDirs.add(folder);
    const target = path.join(folder, "target.md");
    if (exists) await fs.writeFile(target, "unchanged", "utf8");
    const agent = makeAgent({ promptTemplate: "legacy instructions" });
    const managedRoot = path.join(process.env.PAPERCLIP_HOME!, "instances", "instructions-service-test", "companies", "company-1", "agents", "agent-1", "instructions");
    await fs.mkdir(managedRoot, { recursive: true });
    await fs.symlink(target, path.join(managedRoot, "AGENTS.md"));
    await expect(agentInstructionsService().writeFile(agent, "notes.md", "x")).rejects.toMatchObject({ status: 422 });
    expect(await fs.readFile(target, "utf8").catch(() => null)).toBe(exists ? "unchanged" : null);
  });

  it("leaves an outside root fully usable when the instance is unrestricted", async () => {
    const externalRoot = await makeTempDir("paperclip-outside-unrestricted-");
    cleanupDirs.add(externalRoot);
    await fs.writeFile(path.join(externalRoot, "AGENTS.md"), "plain instructions", "utf8");
    const restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: false }) });
    try {
      const agent = makeAgent({ instructionsBundleMode: "external", instructionsRootPath: externalRoot, instructionsEntryFile: "AGENTS.md" });
      const svc = agentInstructionsService();
      expect((await svc.getBundle(agent)).rootPath).toBe(externalRoot);
      expect((await svc.readFile(agent, "AGENTS.md")).content).toBe("plain instructions");
    } finally { restoreFloor(); }
  });

  it("refuses an external root without the entry file when the entry must already exist", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-home-");
    const managedRoot = path.join(paperclipHome, "instances", "test-instance", "companies", "company-1", "agents", "agent-1", "instructions");
    const externalRoot = await makeTempDir("paperclip-agent-instructions-existing-external-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(externalRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";
    await fs.mkdir(managedRoot, { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Managed Agent\n", "utf8");
    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsBundleMode: "managed",
      instructionsRootPath: managedRoot,
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: path.join(managedRoot, "AGENTS.md"),
    });
    const missingRoot = path.join(externalRoot, "missing");

    await expect(svc.updateBundle(agent, { mode: "external", rootPath: missingRoot, entryFile: "AGENTS.md", requireExistingEntry: true }))
      .rejects.toThrow(`No directory exists at ${missingRoot}`);
    await expect(fs.stat(missingRoot)).rejects.toThrow();
    await expect(svc.updateBundle(agent, { mode: "external", rootPath: externalRoot, entryFile: "AGENTS", requireExistingEntry: true }))
      .rejects.toThrow(`AGENTS was not found in ${externalRoot}`);
    expect(await fs.readdir(externalRoot)).toEqual([]);

    await fs.writeFile(path.join(externalRoot, "AGENTS"), "# External Agent\n", "utf8");
    const result = await svc.updateBundle(agent, { mode: "external", rootPath: externalRoot, entryFile: "AGENTS", requireExistingEntry: true });
    expect(result.bundle).toMatchObject({ mode: "external", rootPath: externalRoot, entryFile: "AGENTS" });
    await expect(fs.readFile(path.join(externalRoot, "AGENTS"), "utf8")).resolves.toBe("# External Agent\n");
  });

  it("creates the target entry file when switching to a new external root", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-home-");
    const managedRoot = path.join(
      paperclipHome,
      "instances",
      "test-instance",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "instructions",
    );
    const externalRoot = await makeTempDir("paperclip-agent-instructions-new-external-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(externalRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    await fs.mkdir(managedRoot, { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Managed Agent\n", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsBundleMode: "managed",
      instructionsRootPath: managedRoot,
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: path.join(managedRoot, "AGENTS.md"),
    });

    const result = await svc.updateBundle(agent, {
      mode: "external",
      rootPath: externalRoot,
      entryFile: "docs/AGENTS.md",
    });

    expect(result.bundle.mode).toBe("external");
    expect(result.bundle.rootPath).toBe(externalRoot);
    await expect(fs.readFile(path.join(externalRoot, "docs", "AGENTS.md"), "utf8")).resolves.toBe("# Managed Agent\n");
  });

  it("filters junk files, dependency bundles, and python caches from bundle listings and exports", async () => {
    const externalRoot = await makeTempDir("paperclip-agent-instructions-ignore-");
    cleanupDirs.add(externalRoot);

    await fs.writeFile(path.join(externalRoot, "AGENTS.md"), "# External Agent\n", "utf8");
    await fs.writeFile(path.join(externalRoot, ".gitignore"), "node_modules/\n", "utf8");
    await fs.writeFile(path.join(externalRoot, ".DS_Store"), "junk", "utf8");
    await fs.mkdir(path.join(externalRoot, "docs"), { recursive: true });
    await fs.writeFile(path.join(externalRoot, "docs", "TOOLS.md"), "## Tools\n", "utf8");
    await fs.writeFile(path.join(externalRoot, "docs", "module.pyc"), "compiled", "utf8");
    await fs.writeFile(path.join(externalRoot, "docs", "._TOOLS.md"), "appledouble", "utf8");
    await fs.mkdir(path.join(externalRoot, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(externalRoot, "node_modules", "pkg", "index.js"), "export {};\n", "utf8");
    await fs.mkdir(path.join(externalRoot, "python", "__pycache__"), { recursive: true });
    await fs.writeFile(
      path.join(externalRoot, "python", "__pycache__", "module.cpython-313.pyc"),
      "compiled",
      "utf8",
    );
    await fs.mkdir(path.join(externalRoot, ".pytest_cache"), { recursive: true });
    await fs.writeFile(path.join(externalRoot, ".pytest_cache", "README.md"), "cache", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsBundleMode: "external",
      instructionsRootPath: externalRoot,
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: path.join(externalRoot, "AGENTS.md"),
    });

    const bundle = await svc.getBundle(agent);
    const exported = await svc.exportFiles(agent);

    expect(bundle.files.map((file) => file.path)).toEqual([".gitignore", "AGENTS.md", "docs/TOOLS.md"]);
    expect(Object.keys(exported.files).sort((left, right) => left.localeCompare(right))).toEqual([
      ".gitignore",
      "AGENTS.md",
      "docs/TOOLS.md",
    ]);
  });

  it.skipIf(process.platform === "win32")("rejects instruction symlinks for immutable runner snapshots without changing legacy exports", async () => {
    const externalRoot = await makeTempDir("paperclip-agent-instructions-symlink-");
    const outsideRoot = await makeTempDir("paperclip-agent-instructions-outside-");
    cleanupDirs.add(externalRoot);
    cleanupDirs.add(outsideRoot);
    await fs.writeFile(path.join(externalRoot, "AGENTS.md"), "Read sibling.md\n", "utf8");
    await fs.writeFile(path.join(outsideRoot, "secret.md"), "must not enter the bundle\n", "utf8");
    await fs.symlink(path.join(outsideRoot, "secret.md"), path.join(externalRoot, "sibling.md"));
    const agent = makeAgent({
      instructionsBundleMode: "external",
      instructionsRootPath: externalRoot,
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: path.join(externalRoot, "AGENTS.md"),
    });
    const svc = agentInstructionsService();

    await expect(svc.exportFiles(agent)).resolves.toMatchObject({
      files: { "AGENTS.md": "Read sibling.md\n" },
    });
    await expect(svc.exportFiles(agent, { rejectSymlinks: true }))
      .rejects.toThrow("Instructions bundle may not contain symlinks: sibling.md");
  });

  it("recovers a managed bundle from disk when bundle config metadata is missing", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-recover-");
    cleanupDirs.add(paperclipHome);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const managedRoot = path.join(
      paperclipHome,
      "instances",
      "test-instance",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "instructions",
    );
    await fs.mkdir(managedRoot, { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Recovered Agent\n", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({});

    const bundle = await svc.getBundle(agent);
    const exported = await svc.exportFiles(agent);

    expect(bundle.mode).toBe("managed");
    expect(bundle.rootPath).toBe(managedRoot);
    expect(bundle.files.map((file) => file.path)).toEqual(["AGENTS.md"]);
    expect(exported.files).toEqual({ "AGENTS.md": "# Recovered Agent\n" });
  });

  it("prefers the managed bundle on disk when managed metadata points at a stale root", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-stale-managed-");
    const staleRoot = await makeTempDir("paperclip-agent-instructions-stale-root-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(staleRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const managedRoot = path.join(
      paperclipHome,
      "instances",
      "test-instance",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "instructions",
    );
    await fs.mkdir(managedRoot, { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Managed Agent\n", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsBundleMode: "managed",
      instructionsRootPath: staleRoot,
      instructionsEntryFile: "docs/MISSING.md",
      instructionsFilePath: path.join(staleRoot, "docs", "MISSING.md"),
    });

    const bundle = await svc.getBundle(agent);
    const exported = await svc.exportFiles(agent);

    expect(bundle.mode).toBe("managed");
    expect(bundle.rootPath).toBe(managedRoot);
    expect(bundle.entryFile).toBe("docs/MISSING.md");
    expect(bundle.files.map((file) => file.path)).toEqual(["AGENTS.md"]);
    expect(bundle.warnings).toEqual([
      `Recovered managed instructions from disk at ${managedRoot}; ignoring stale configured root ${staleRoot}.`,
    ]);
    expect(exported.files).toEqual({ "AGENTS.md": "# Managed Agent\n" });
  });

  it("heals stale managed metadata when writing bundle files", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-heal-write-");
    const staleRoot = await makeTempDir("paperclip-agent-instructions-heal-write-stale-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(staleRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const managedRoot = path.join(
      paperclipHome,
      "instances",
      "test-instance",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "instructions",
    );
    await fs.mkdir(path.join(managedRoot, "docs"), { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Managed Agent\n", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsBundleMode: "managed",
      instructionsRootPath: staleRoot,
      instructionsEntryFile: "docs/MISSING.md",
      instructionsFilePath: path.join(staleRoot, "docs", "MISSING.md"),
    });

    const result = await svc.writeFile(agent, "docs/TOOLS.md", "## Tools\n");

    expect(result.adapterConfig).toMatchObject({
      instructionsBundleMode: "managed",
      instructionsRootPath: managedRoot,
      instructionsEntryFile: "docs/MISSING.md",
      instructionsFilePath: path.join(managedRoot, "docs/MISSING.md"),
    });
    await expect(fs.readFile(path.join(managedRoot, "docs", "TOOLS.md"), "utf8")).resolves.toBe("## Tools\n");
  });

  it("heals stale managed metadata when deleting bundle files", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-heal-delete-");
    const staleRoot = await makeTempDir("paperclip-agent-instructions-heal-delete-stale-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(staleRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const managedRoot = path.join(
      paperclipHome,
      "instances",
      "test-instance",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "instructions",
    );
    await fs.mkdir(path.join(managedRoot, "docs"), { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Managed Agent\n", "utf8");
    await fs.writeFile(path.join(managedRoot, "docs", "TOOLS.md"), "## Tools\n", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsBundleMode: "managed",
      instructionsRootPath: staleRoot,
      instructionsEntryFile: "docs/MISSING.md",
      instructionsFilePath: path.join(staleRoot, "docs", "MISSING.md"),
    });

    const result = await svc.deleteFile(agent, "docs/TOOLS.md");

    expect(result.adapterConfig).toMatchObject({
      instructionsBundleMode: "managed",
      instructionsRootPath: managedRoot,
      instructionsEntryFile: "docs/MISSING.md",
      instructionsFilePath: path.join(managedRoot, "docs/MISSING.md"),
    });
    await expect(fs.stat(path.join(managedRoot, "docs", "TOOLS.md"))).rejects.toThrow();
    expect(result.bundle.files.map((file) => file.path)).toEqual(["AGENTS.md"]);
  });

  it("recovers the managed bundle when stale root metadata is present but mode is missing", async () => {
    const paperclipHome = await makeTempDir("paperclip-agent-instructions-partial-managed-");
    const staleRoot = await makeTempDir("paperclip-agent-instructions-partial-root-");
    cleanupDirs.add(paperclipHome);
    cleanupDirs.add(staleRoot);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const managedRoot = path.join(
      paperclipHome,
      "instances",
      "test-instance",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "instructions",
    );
    await fs.mkdir(managedRoot, { recursive: true });
    await fs.writeFile(path.join(managedRoot, "AGENTS.md"), "# Managed Agent\n", "utf8");

    const svc = agentInstructionsService();
    const agent = makeAgent({
      instructionsRootPath: staleRoot,
      instructionsEntryFile: "docs/MISSING.md",
    });

    const bundle = await svc.getBundle(agent);
    const exported = await svc.exportFiles(agent);

    expect(bundle.mode).toBe("managed");
    expect(bundle.rootPath).toBe(managedRoot);
    expect(bundle.entryFile).toBe("docs/MISSING.md");
    expect(bundle.files.map((file) => file.path)).toEqual(["AGENTS.md"]);
    expect(bundle.warnings).toEqual([
      `Recovered managed instructions from disk at ${managedRoot}; ignoring stale configured root ${staleRoot}.`,
    ]);
    expect(exported.files).toEqual({ "AGENTS.md": "# Managed Agent\n" });
  });
});
