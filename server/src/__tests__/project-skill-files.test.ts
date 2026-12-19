import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { createTarballFromDirectory } from "@paperclipai/adapter-utils/sandbox-managed-runtime";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { agents, companies, companyMemberships, companySkills, createDb, projects, projectWorkspaces } from "@paperclipai/db";
import { prepareClaudePromptBundle } from "../../../packages/adapters/claude-local/src/server/prompt-cache.js";
import { errorHandler } from "../middleware/index.js";
import { companySkillRoutes } from "../routes/company-skills.js";
import { companySkillService } from "../services/company-skills.js";
import { skillImportError } from "../services/project-skill-files.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const OUTSIDE = "MADE-UP OUTSIDE TEXT";
const publishedFiles = {
  "SKILL.md": "---\nname: Example\n---\ninside\n",
  "references/note.md": "inside note\n",
};

describe.skipIf(!support.supported)("project skill files", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let root: string;
  let workspace: string;
  let outside: string;
  let otherWorkspace: string;
  let skillDir: string;
  let companyId: string;
  let agentId: string;
  let skillId: string;
  let actor: Record<string, unknown>;
  let server: Server;
  const previous = { home: process.env.PAPERCLIP_HOME, instance: process.env.PAPERCLIP_INSTANCE_ID };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("project-skill-files-");
    db = createDb(tempDb.connectionString);
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "project-skill-files-")));
    process.env.PAPERCLIP_HOME = path.join(root, "home");
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    server = startServer();
    await once(server, "listening");
  }, 120_000);

  afterAll(async () => {
    if (previous.home === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previous.home;
    if (previous.instance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = previous.instance;
    server?.closeAllConnections();
    server?.close();
    await tempDb?.cleanup();
    execFileSync("chmod", ["-R", "u+w", root]);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function addCompany(cwd: string) {
    const [company, project, workspaceId, agent] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await fs.mkdir(path.join(cwd, "skills/example/references"), { recursive: true });
    for (const [name, contents] of Object.entries(publishedFiles)) await fs.writeFile(path.join(cwd, "skills/example", name), contents);
    await fs.writeFile(path.join(cwd, "shared.md"), "shared note\n");
    await db.insert(companies).values({ id: company, name: "Example", issuePrefix: `T${company.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(projects).values({ id: project, companyId: company, name: "Example" });
    await db.insert(projectWorkspaces).values({ id: workspaceId, companyId: company, projectId: project, name: "Primary", cwd, isPrimary: true });
    await db.insert(agents).values({ id: agent, companyId: company, name: "Agent", role: "engineer", adapterType: "claude_local", adapterConfig: {} });
    await db.insert(companyMemberships).values({ companyId: company, principalType: "user", principalId: "member", status: "active", membershipRole: "member" });
    return { company, project, agent };
  }

  function startServer() {
    const routes = express();
    routes.use(express.json());
    routes.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    routes.use("/api", companySkillRoutes(db));
    routes.use(errorHandler);
    return routes.listen(0, "127.0.0.1");
  }
  const app = () => server;

  const files = () => `/api/companies/${companyId}/skills/${skillId}/files`;
  const view = (name: string) => request(app()).get(files()).query({ path: name });
  const member = () => ({ type: "board", userId: "member", source: "session", isInstanceAdmin: false, companyIds: [companyId],
    memberships: [{ companyId, status: "active", membershipRole: "member" }] });
  const admin = () => ({ type: "board", userId: "local-board", source: "local_implicit", companyIds: [companyId], isInstanceAdmin: false });

  const installation = async () => (await db.select().from(companySkills).where(eq(companySkills.id, skillId)))[0]!;

  async function runSkill(snapshotLatest = true) {
    const { key, currentVersionId } = await installation();
    expect(currentVersionId).toBeTruthy();
    const entries = await companySkillService(db).listRuntimeSkillEntries(companyId, { snapshotLatest, onlyKeys: new Set([key]) });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceStatus: "available", versionId: currentVersionId });
    const read: Record<string, string> = {};
    const walk = async (directory: string, base = "") => {
      for (const name of await fs.readdir(directory)) {
        const target = path.join(directory, name);
        if ((await fs.stat(target)).isDirectory()) await walk(target, `${base}${name}/`);
        else read[`${base}${name}`] = await fs.readFile(target, "utf8");
      }
    };
    await walk(entries[0]!.source);
    return { read, source: entries[0]!.source, entry: entries[0]! };
  }

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(root, "case-"));
    workspace = path.join(base, "workspace");
    outside = path.join(base, "outside");
    otherWorkspace = path.join(base, "other-workspace");
    const added = await addCompany(workspace);
    await addCompany(otherWorkspace);
    ({ company: companyId, agent: agentId } = added);
    skillDir = path.join(workspace, "skills/example");
    await fs.mkdir(path.join(outside, "references"), { recursive: true });
    for (const name of ["SKILL.md", "note.md", "references/note.md"]) await fs.writeFile(path.join(outside, name), `${OUTSIDE}\n`);
    actor = admin();
    const scan = await request(app()).post(`/api/companies/${companyId}/skills/scan-projects`).send({ projectIds: [added.project], mode: "import" });
    expect(scan.body.imported).toHaveLength(1);
    skillId = scan.body.imported[0].id;
    actor = member();
  });

  it("publishes changed links without checking the workspace inside a database transaction", async () => {
    await fs.writeFile(path.join(skillDir, "references/note.md"), "republished");
    const before = (await installation()).currentVersionId;
    const transaction = db.transaction.bind(db);
    const paths = vi.spyOn(fs, "realpath");
    const checked: string[] = [];
    const transactions = vi.spyOn(db, "transaction").mockImplementation((action, config) => transaction(async tx => {
      const start = paths.mock.calls.length;
      try { return await action(tx); }
      finally {
        for (const [file] of paths.mock.calls.slice(start)) if (String(file).startsWith(workspace)) checked.push(String(file));
      }
    }, config));
    try { await companySkillService(db).refreshLocalSkills(companyId, [skillId]); }
    finally { transactions.mockRestore(); paths.mockRestore(); }
    expect((await installation()).currentVersionId).not.toBe(before);
    expect(checked).toEqual([]);
  });

  it("does not turn another company's installation into a workspace skill", async () => {
    const { source } = await runSkill();
    const [other] = await db.update(projectWorkspaces).set({ cwd: source })
      .where(eq(projectWorkspaces.cwd, otherWorkspace)).returning();
    const scan = await companySkillService(db).scanProjectWorkspaces(other!.companyId, { mode: "import" });
    expect(scan.candidates).toMatchObject([{ status: "skipped" }]);
    expect(scan.imported).toEqual([]);
    expect(scan.updated).toEqual([]);
    expect(await fs.readFile(path.join(source, "SKILL.md"), "utf8")).toBe(publishedFiles["SKILL.md"]);
  });

  const replace = async (target: string, link: string) => {
    await fs.rm(target, { recursive: true, force: true });
    await fs.symlink(link, target);
  };
  const LINKS: Array<[string, keyof typeof publishedFiles, () => Promise<void>]> = [
    ["a file", "references/note.md", () => replace(path.join(skillDir, "references/note.md"), path.join(outside, "note.md"))],
    ["its folder", "references/note.md", () => replace(path.join(skillDir, "references"), path.join(outside, "references"))],
    ["SKILL.md", "SKILL.md", () => replace(path.join(skillDir, "SKILL.md"), path.join(outside, "SKILL.md"))],
    ["SKILL.md, to a file that does not exist,", "SKILL.md", () => replace(path.join(skillDir, "SKILL.md"), path.join(outside, "missing/SKILL.md"))],
    ["the skill folder", "references/note.md", () => replace(skillDir, outside)],
    ["a folder above the skill", "references/note.md", async () => {
      await fs.mkdir(path.join(outside, "skills/example/references"), { recursive: true });
      for (const name of ["SKILL.md", "references/note.md"]) await fs.writeFile(path.join(outside, "skills/example", name), `${OUTSIDE}\n`);
      await replace(path.join(workspace, "skills"), path.join(outside, "skills"));
    }],
    ["a chain of links", "references/note.md", async () => {
      await fs.mkdir(path.join(workspace, "p/q"), { recursive: true });
      await fs.symlink("../..", path.join(workspace, "p/q/r"));
      await replace(path.join(skillDir, "references"), "../../p/q/r/../outside/references");
    }],
  ];

  async function refreshUnsafeSource() {
    // A refused root can be skipped. A linked file in a known root rejects the update.
    await companySkillService(db).refreshInventory(companyId).catch(error => {
      expect(error).toMatchObject({
        status: 422, details: { code: expect.stringMatching(/^skill_(contains_links|file_outside_project|file_is_link|changed)$/) },
      });
    });
  }

  async function expectPreserved() {
    const { currentVersionId } = await installation();
    await refreshUnsafeSource();
    expect((await installation()).currentVersionId).toBe(currentVersionId);
    for (const [name, content] of Object.entries(publishedFiles)) {
      const response = await view(name);
      expect(response.status).toBe(200);
      expect(response.body.content).toBe(content);
      expect(JSON.stringify(response.body)).not.toContain(OUTSIDE);
    }
    const { read, entry } = await runSkill();
    expect(read).toEqual(publishedFiles);
    return entry;
  }

  it.each(LINKS)("keeps the complete version for members, agents and uploads when %s leads outside", async (_place, file, link) => {
    await link();
    expect((await view(file)).body.content).toContain("inside");
    const entry = await expectPreserved();
    actor = { type: "agent", agentId, companyId, source: "agent_key" };
    const response = await view(file);
    expect(response.status).toBe(200);
    expect(response.body.content).toBe(publishedFiles[file]);
    expect(JSON.stringify(response.body)).not.toContain(OUTSIDE);
    const bundle = await prepareClaudePromptBundle({ companyId, skills: [entry], instructionsContents: null, onLog: async () => {} });
    const archivePath = path.join(path.dirname(workspace), "upload.tar");
    await createTarballFromDirectory({ localDir: bundle.rootDir, archivePath, followSymlinks: true });
    const upload = execFileSync("tar", ["-xOf", archivePath], { encoding: "utf8" });
    for (const content of Object.values(publishedFiles)) expect(upload).toContain(content);
    expect(upload).not.toContain(OUTSIDE);
  });

  it("keeps a skill within its own company", async () => {
    await fs.writeFile(path.join(otherWorkspace, "skills/example/references/note.md"), OUTSIDE);
    await replace(path.join(skillDir, "references"), path.join(otherWorkspace, "skills/example/references"));
    await expectPreserved();
  });

  it.each(LINKS)("never supplies an unversioned legacy folder when %s leads outside", async (_place, _file, link) => {
    await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.id, skillId));
    await link();
    await refreshUnsafeSource();
    const { key, currentVersionId } = await installation();
    expect(currentVersionId).toBeNull();
    const entries = await companySkillService(db).listRuntimeSkillEntries(companyId, { onlyKeys: new Set([key]) });
    expect(entries).toMatchObject([{ sourceStatus: "missing", versionId: null }]);
    expect(entries[0]!.source).not.toBe(skillDir);
  });

  it("publishes an unversioned legacy skill only on explicit refresh", async () => {
    await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.id, skillId));
    const { key } = await installation();
    const service = companySkillService(db);
    const entries = await service.listRuntimeSkillEntries(companyId, { onlyKeys: new Set([key]), snapshotLatest: true });
    expect(entries).toMatchObject([{ sourceStatus: "missing", versionId: null }]);
    expect((await installation()).currentVersionId).toBeNull();
    await service.refreshInventory(companyId);
    expect((await runSkill()).read).toEqual(publishedFiles);
  });

  it("only prunes a missing unassigned skill after explicit refresh", async () => {
    await fs.rm(skillDir, { recursive: true });
    expect((await runSkill()).read).toEqual(publishedFiles);
    await companySkillService(db).refreshInventory(companyId);
    expect(await installation()).toBeUndefined();
  });

  it.each(LINKS)("changes nothing outside when %s leads outside", async (place, file, link) => {
    await link();
    const before = await fs.stat(path.join(outside, file === "SKILL.md" ? file : "references/note.md"), { bigint: true });
    actor = admin();
    const edit = await request(app()).patch(files()).send({ path: file, content: "---\nname: Example\n---\nedited\n" });
    const add = file === "SKILL.md" ? null : await request(app()).patch(files()).send({ path: "references/new.md", content: "new\n" });
    const remove = await request(app()).delete(files()).send({ path: "references", target: "folder" });
    const after = await fs.stat(path.join(outside, file === "SKILL.md" ? file : "references/note.md"), { bigint: true });
    expect({ ino: after.ino, mtime: after.mtimeNs, ctime: after.ctimeNs }).toEqual({ ino: before.ino, mtime: before.mtimeNs, ctime: before.ctimeNs });
    expect(edit.status).toBe(422);
    if (place.includes("does not exist")) await expect(fs.lstat(path.join(outside, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
    if (add && place !== "a file") expect(add.status).toBe(422);
    expect((await fs.readdir(path.join(outside, "references"))).sort()).toEqual(["note.md"]);
    if (!["a file", "SKILL.md", "SKILL.md, to a file that does not exist,"].includes(place)) expect(remove.status).toBeGreaterThanOrEqual(400);
  });

  it.each([
    ["a run", { snapshotLatest: true }],
    ["a resumed run without a pin", { admittedVersionsOnly: true, stored: null }],
    ["a resumed run pinned to the current version", { admittedVersionsOnly: true, stored: "current" }],
    ["the skill list of an agent", { materializeMissing: false }],
    ["a change of the skills of an agent", {}],
  ])("gives %s a copy without links, never the project folder", async (_place, { stored, ...options }: Record<string, unknown>) => {
    // Give each case a cold digest even when another company already mounted a copy.
    const image = Buffer.concat([Buffer.from([0, 255, 1, 254]), Buffer.from(companyId)]);
    await fs.mkdir(path.join(workspace, "scripts"), { recursive: true });
    await fs.writeFile(path.join(workspace, "SKILL.md"), "---\nname: Top\n---\ninside top\n");
    await fs.writeFile(path.join(workspace, "scripts/run.sh"), "echo\n", { mode: 0o755 });
    await fs.writeFile(path.join(workspace, "scripts/image.png"), image);
    for (const folder of [".git", "node_modules", "other"]) {
      await fs.mkdir(path.join(workspace, folder), { recursive: true });
      await fs.symlink(outside, path.join(workspace, folder, "link"));
    }
    await fs.symlink(outside, path.join(workspace, "link"));
    actor = admin();
    const [project] = await db.select().from(projects).where(eq(projects.companyId, companyId));
    const scan = await request(app()).post(`/api/companies/${companyId}/skills/scan-projects`).send({ projectIds: [project!.id], mode: "import" });
    const top = [...scan.body.imported, ...scan.body.updated].find((skill: { sourceLocator: string }) => skill.sourceLocator.endsWith("/workspace"));
    const service = companySkillService(db);
    const onlyKeys = new Set<string>([top.key]);
    const version = stored === "current"
      ? (await service.listRuntimeSkillEntries(companyId, { snapshotLatest: true, onlyKeys }))[0]!.versionId! : null;
    const read = () => service.listRuntimeSkillEntries(companyId, {
      ...options, onlyKeys, ...(stored === undefined ? {} : { versionSelections: new Map([[top.key, version]]) }),
    });
    if ("materializeMissing" in options || stored === null) {
      const [cold] = await read();
      expect(cold!.sourceStatus).toBe(stored === null ? "available" : "missing");
      expect(cold!.source.startsWith(workspace)).toBe(false);
      await expect(fs.stat(cold!.source)).rejects.toMatchObject({ code: "ENOENT" });
      await service.listRuntimeSkillEntries(companyId, { onlyKeys, snapshotLatest: true });
    }
    const [entry] = await read();
    const [[again], [same]] = await Promise.all([read(), read()]);
    expect(entry).toMatchObject({ sourceStatus: "available" });
    expect([again!.source, same!.source]).toEqual([entry!.source, entry!.source]);
    // Reattachment uses admission metadata alone. A fresh directory consumer
    // of the same selection gets the installed files.
    if ("admittedVersionsOnly" in options) expect(entry!.source).toBe("");
    const [mounted] = await service.listRuntimeSkillEntries(companyId, { onlyKeys, snapshotLatest: true });
    expect(mounted!.versionId).toBe(entry!.versionId);
    const source = await fs.realpath(mounted!.source);
    expect(source.startsWith(await fs.realpath(workspace))).toBe(false);
    const files = (await fs.readdir(source, { recursive: true })).sort();
    expect(files).toEqual(["SKILL.md", "scripts", "scripts/image.png", "scripts/run.sh"]);
    expect((await fs.readFile(path.join(source, "scripts/image.png"))).equals(image)).toBe(true);
    expect((await fs.stat(path.join(source, "scripts/run.sh"))).mode & 0o100).toBe(0o100);
  });

  describe("when the skill changes while Paperclip reads it", () => {
    const remove = (target: string) => fs.rm(target, { recursive: true });
    const CHANGES: Array<{ what: string; after: string; change: () => Promise<void> }> = [
      { what: "a link replaces a folder", after: "references", change: () => replace(path.join(skillDir, "references"), outside) },
      { what: "a link replaces a deeper folder", after: "note.md", change: () => replace(path.join(skillDir, "references/deep"), outside) },
      { what: "a link replaces a file", after: "more.md", change: () => replace(path.join(skillDir, "references/note.md"), path.join(outside, "note.md")) },
      { what: "a link replaces SKILL.md", after: "more.md", change: () => replace(path.join(skillDir, "SKILL.md"), path.join(outside, "SKILL.md")) },
      { what: "a link replaces the skill folder", after: "more.md", change: () => replace(skillDir, outside) },
      { what: "a folder disappears", after: "references", change: () => remove(path.join(skillDir, "references")) },
      { what: "a file disappears", after: "more.md", change: () => remove(path.join(skillDir, "references/note.md")) },
      { what: "a folder replaces a file", after: "more.md", change: async () => {
        await remove(path.join(skillDir, "references/note.md"));
        await fs.mkdir(path.join(skillDir, "references/note.md"));
      } },
      { what: "SKILL.md disappears", after: "references", change: () => remove(path.join(skillDir, "SKILL.md")) },
      { what: "the skill folder disappears", after: "more.md", change: () => remove(skillDir) },
    ];
    let isChanged: boolean;
    const changeAfterListing = (name: string, change: () => Promise<void>, moment = 1) => {
      isChanged = false;
      let listings = 0;
      const readdir = fs.readdir.bind(fs);
      vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof readdir>) => {
        const location = await fs.realpath(String(args[0])).catch(() => "");
        const entries = await readdir(...args);
        if ((location === skillDir || location.startsWith(`${skillDir}/`)) && entries.some((entry: unknown) => (entry as { name?: string }).name === name) && (listings += 1) === moment) {
          isChanged = true;
          await change();
        }
        return entries;
      }) as never);
    };
    beforeEach(async () => {
      await fs.mkdir(path.join(skillDir, "references/deep"), { recursive: true });
      await fs.writeFile(path.join(skillDir, "references/deep/more.md"), "inside more\n");
      await fs.writeFile(path.join(outside, "more.md"), `${OUTSIDE}\n`);
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it.each(CHANGES)("keeps the entire prior version on a refresh race when $what", async ({ after, change }) => {
      const { currentVersionId } = await installation();
      changeAfterListing(after, change);
      await expect(companySkillService(db).refreshInventory(companyId)).rejects.toMatchObject({
        status: 422, details: { code: expect.stringMatching(/^skill_(file_outside_project|file_is_link|changed)$/) },
      });
      vi.restoreAllMocks();
      expect(isChanged).toBe(true);
      expect((await installation()).currentVersionId).toBe(currentVersionId);
      for (const snapshotLatest of [true, false]) expect((await runSkill(snapshotLatest)).read).toEqual(publishedFiles);
      expect((await view("references/note.md")).body.content).toBe(publishedFiles["references/note.md"]);
    }, 30_000);

    it.each(CHANGES.flatMap((entry) => (["SKILL.md", "folder", "scan"] as const).map((source) => ({ ...entry, source })))
      .filter(({ source, after }) => source !== "SKILL.md" || after !== "references"))(
      "an import never saves a list with a missing or linked file: $what (from: $source)", async ({ after, change, source }) => {
        actor = admin();
        const original = path.join(path.dirname(workspace), "original");
        await fs.cp(skillDir, original, { recursive: true });
        const projectId = (await db.select().from(projectWorkspaces).where(eq(projectWorkspaces.companyId, companyId)))[0]!.projectId;
        let refused = 0;
        for (let moment = 1; ; moment += 1) {
          await db.delete(companySkills).where(eq(companySkills.companyId, companyId));
          await fs.rm(skillDir, { recursive: true, force: true });
          await fs.cp(original, skillDir, { recursive: true });
          changeAfterListing(after, change, moment);
          const response = source === "scan"
            ? await request(app()).post(`/api/companies/${companyId}/skills/scan-projects`).send({ projectIds: [projectId], mode: "import" })
            : await request(app()).post(`/api/companies/${companyId}/skills/import`)
              .send({ source: source === "folder" ? path.dirname(skillDir) : path.join(skillDir, "SKILL.md") });
          vi.restoreAllMocks();
          if (!isChanged) {
            expect(moment).toBeGreaterThan(1);
            break;
          }
          expect([source === "scan" ? 200 : 201, 422], `moment ${moment}: ${JSON.stringify(response.body)}`).toContain(response.status);
          const saved = (await db.select().from(companySkills).where(eq(companySkills.companyId, companyId))).filter(({ name }) => name === "Example");
          if (response.status === 422) {
            expect(response.body.code).toMatch(/^skill_(contains_links|file_outside_project|file_is_link|changed)$/);
            expect(saved).toHaveLength(0);
          }
          if (saved.length === 0) refused += 1;
          expect(JSON.stringify(saved)).not.toContain(OUTSIDE);
          for (const { path: name } of saved.flatMap(({ fileInventory }) => fileInventory as Array<{ path: string }>)) {
            const target = path.join(skillDir, name);
            expect(await fs.realpath(target).catch(() => null), `moment ${moment} saved ${name}`).toBe(target);
            expect((await fs.stat(target)).isFile(), `moment ${moment} saved ${name}`).toBe(true);
          }
        }
        expect(refused).toBeGreaterThan(0);
      }, 60_000);
  });

  it("a folder that became a loop of links counts as changed", () => {
    const loop = Object.assign(new Error("loop"), { code: "ELOOP" });
    expect(skillImportError(loop)).toMatchObject({ status: 422, details: { code: "skill_changed" } });
    const disk = Object.assign(new Error("disk"), { code: "EIO" });
    expect(skillImportError(disk)).toBe(disk);
  });

  it("keeps one saved version when nothing changes", async () => {
    const first = await runSkill();
    expect(first.read["references/note.md"]).toBe("inside note\n");
    expect((await runSkill()).source).toBe(first.source);
    await companySkillService(db).refreshInventory(companyId);
    expect((await runSkill()).entry.versionId).toBe(first.entry.versionId);
  });

  it("edits, adds and deletes ordinary files as before", async () => {
    actor = admin();
    expect((await request(app()).patch(files()).send({ path: "references/note.md", content: "edited\n" })).body.content).toBe("edited\n");
    expect((await request(app()).patch(files()).send({ path: "references/deep/new.md", content: "new\n" })).status).toBe(200);
    expect((await request(app()).delete(files()).send({ path: "references/deep", target: "folder" })).status).toBe(200);
    expect(await fs.readdir(path.join(skillDir, "references"))).toEqual(["note.md"]);
    expect((await runSkill()).read).toEqual({ ...publishedFiles, "references/note.md": "edited\n" });
  });

  it.each(["a file", "the skill folder"])("uses the saved text when the project of a scanned skill is not known and %s leads outside", async (place) => {
    await LINKS.find(([name]) => name === place)![2]();
    await db.delete(projectWorkspaces).where(eq(projectWorkspaces.companyId, companyId));
    await db.update(companySkills).set({ metadata: { sourceKind: "project_scan", workspaceCwd: path.join(root, "moved") } }).where(eq(companySkills.id, skillId));
    await expectPreserved();
    actor = admin();
    expect((await request(app()).patch(files()).send({ path: "SKILL.md", content: "edited\n" })).status).toBe(422);
    expect(await fs.readFile(path.join(outside, "SKILL.md"), "utf8")).toBe(`${OUTSIDE}\n`);
  });

  describe("with a folder elsewhere that links to the skills of a project", () => {
    let alias: string;
    beforeEach(async () => {
      alias = path.join(path.dirname(workspace), "alias");
      await fs.symlink(path.join(workspace, "skills"), alias);
      actor = admin();
    });

    it.each(["example", "example/SKILL.md"])("saves the real place of an import from alias/%s", async (source) => {
      await db.delete(companySkills).where(eq(companySkills.id, skillId));
      const response = await request(app()).post(`/api/companies/${companyId}/skills/import`).send({ source: path.join(alias, source) });
      expect(response.status).toBe(201);
      const [saved] = await db.select().from(companySkills).where(eq(companySkills.id, response.body.imported[0].id));
      expect(saved!.sourceLocator).toBe(await fs.realpath(skillDir));
      skillId = saved!.id;
      await replace(path.join(skillDir, "references/note.md"), path.join(outside, "SKILL.md"));
      await expectPreserved();
    });

    it.each(["example", "example/SKILL.md", ""])("updates a skill saved under the link earlier when alias/%s is imported again", async (source) => {
      const written = path.join(alias, "example");
      const key = `local/${createHash("sha256").update(written).digest("hex").slice(0, 10)}/example`;
      await db.update(companySkills).set({ key, sourceLocator: written, metadata: { sourceKind: "local_path", skillKey: key } }).where(eq(companySkills.id, skillId));
      for (let time = 0; time < 2; time += 1) {
        const response = await request(app()).post(`/api/companies/${companyId}/skills/import`).send({ source: path.join(alias, source) });
        expect(response.status).toBe(201);
        expect(response.body.imported.map(({ id }: { id: string }) => id)).toEqual([skillId]);
      }
      const saved = (await db.select().from(companySkills).where(eq(companySkills.companyId, companyId))).filter(({ name }) => name === "Example");
      expect(saved.map((skill) => [skill.id, skill.key, skill.sourceLocator])).toEqual([[skillId, key, await fs.realpath(skillDir)]]);
    });

    const saveUnderLink = async (sourceLocator: string) => {
      const key = `local/${createHash("sha256").update(path.join(alias, "example")).digest("hex").slice(0, 10)}/example`;
      await db.update(companySkills).set({ key, sourceLocator, metadata: { sourceKind: "local_path", skillKey: key } }).where(eq(companySkills.id, skillId));
    };
    const importFrom = async (source: string) => {
      const response = await request(app()).post(`/api/companies/${companyId}/skills/import`).send({ source });
      expect(response.status).toBe(201);
      return response.body.imported.map(({ id }: { id: string }) => id) as string[];
    };

    it("updates the same skill when it is imported through the link and then by its real folder", async () => {
      await saveUnderLink(path.join(alias, "example"));
      for (const source of [path.join(alias, "example"), skillDir, path.join(skillDir, "SKILL.md"), path.join(alias, "example")]) expect(await importFrom(source)).toEqual([skillId]);
    });

    it("adds a second skill when the link now leads to another project", async () => {
      await saveUnderLink(await fs.realpath(skillDir));
      const second = path.join(path.dirname(workspace), "second");
      await fs.cp(workspace, second, { recursive: true });
      await fs.writeFile(path.join(second, "skills/example/SKILL.md"), "---\nname: Example\n---\nsecond project\n");
      const projectId = (await db.select().from(projectWorkspaces).where(eq(projectWorkspaces.companyId, companyId)))[0]!.projectId;
      await db.insert(projectWorkspaces).values({ companyId, projectId, name: "Second", cwd: second });
      await replace(alias, path.join(second, "skills"));
      const [added] = await importFrom(path.join(alias, "example"));
      expect(added).not.toBe(skillId);
      const [first] = await db.select().from(companySkills).where(eq(companySkills.id, skillId));
      expect(first!.sourceLocator).toBe(await fs.realpath(skillDir));
      expect(first!.markdown).not.toContain("second project");
    });

    it("ignores a legacy alias retargeted outside the project before its first refresh", async () => {
      await db.update(companySkills).set({ sourceLocator: path.join(alias, "example"), metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
      await fs.mkdir(path.join(outside, "example/references"), { recursive: true });
      for (const name of ["SKILL.md", "references/note.md"]) await fs.writeFile(path.join(outside, "example", name), OUTSIDE);
      await replace(alias, outside);
      await expectPreserved();
    });

    it("canonicalizes the linked source on refresh, so the link no longer matters", async () => {
      await db.update(companySkills).set({ sourceLocator: path.join(alias, "example"), metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
      await companySkillService(db).refreshInventory(companyId);
      expect((await view("references/note.md")).body.content).toBe("inside note\n");
      expect((await runSkill()).read["references/note.md"]).toBe("inside note\n");
      const [saved] = await db.select().from(companySkills).where(eq(companySkills.id, skillId));
      expect(saved!.sourceLocator).toBe(await fs.realpath(skillDir));
      await fs.mkdir(path.join(outside, "example/references"), { recursive: true });
      for (const name of ["SKILL.md", "references/note.md"]) await fs.writeFile(path.join(outside, "example", name), OUTSIDE);
      await replace(alias, outside);
      expect((await view("references/note.md")).body.content).toBe("inside note\n");
      expect((await runSkill()).read["references/note.md"]).toBe("inside note\n");
      await replace(path.join(skillDir, "references/note.md"), path.join(outside, "SKILL.md"));
      await expectPreserved();
    });
  });

  describe("with a link in the workspace of a task that leads to a project", () => {
    let taskWorkspace: string;
    let secondWorkspace: string;
    const incoming = () => path.join(path.dirname(workspace), "run");
    const runLeavesLink = async (target: string) => {
      const baseline = await captureDirectorySnapshot(taskWorkspace);
      await fs.rm(incoming(), { recursive: true, force: true });
      await fs.cp(taskWorkspace, incoming(), { recursive: true, verbatimSymlinks: true });
      await replace(path.join(incoming(), "alias"), target);
      await mergeDirectoryWithBaseline({ baseline, sourceDir: incoming(), targetDir: taskWorkspace, checkRepositories: true });
      expect(await fs.readlink(path.join(taskWorkspace, "alias"))).toBe(target);
    };
    const importFrom = async (source: string) => {
      const response = await request(app()).post(`/api/companies/${companyId}/skills/import`).send({ source });
      expect(response.status).toBe(201);
      skillId = response.body.imported[0].id;
      return (await db.select().from(companySkills).where(eq(companySkills.id, skillId)))[0]!.sourceLocator;
    };
    beforeEach(async () => {
      actor = admin();
      taskWorkspace = path.join(path.dirname(workspace), "isolated-workspaces/task");
      await fs.mkdir(taskWorkspace, { recursive: true });
      secondWorkspace = path.join(path.dirname(workspace), "second");
      await fs.mkdir(path.join(secondWorkspace, "skills/example/references"), { recursive: true });
      for (const name of ["SKILL.md", "references/note.md"]) await fs.writeFile(path.join(secondWorkspace, "skills/example", name), "second project\n");
      const second = randomUUID();
      await db.insert(projects).values({ id: second, companyId, name: "Second" });
      await db.insert(projectWorkspaces).values({ id: randomUUID(), companyId, projectId: second, name: "Primary", cwd: secondWorkspace, isPrimary: true });
      await runLeavesLink(workspace);
    });

    it("saves the real place, and still reads the first project after a run changes the link", async () => {
      await db.delete(companySkills).where(eq(companySkills.id, skillId));
      expect(await importFrom(path.join(taskWorkspace, "alias/skills/example"))).toBe(await fs.realpath(skillDir));
      await runLeavesLink(secondWorkspace);
      await companySkillService(db).refreshInventory(companyId);
      expect((await view("SKILL.md")).body.content).toContain("inside");
      expect((await runSkill()).read["SKILL.md"]).toContain("inside");
    });

    it("keeps the real place of a legacy skill when the task link changes after refresh", async () => {
      await db.update(companySkills).set({ sourceLocator: path.join(taskWorkspace, "alias/skills/example"), metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
      await companySkillService(db).refreshInventory(companyId);
      expect((await installation()).sourceLocator).toBe(await fs.realpath(skillDir));
      await runLeavesLink(secondWorkspace);
      await companySkillService(db).refreshInventory(companyId);
      expect((await view("SKILL.md")).body.content).toContain("inside");
      expect((await runSkill()).read["SKILL.md"]).toContain("inside");
    });

    it("follows the folder of the project when the project itself is configured under a link", async () => {
      const configured = path.join(path.dirname(workspace), "configured");
      await fs.symlink(workspace, configured);
      await db.update(projectWorkspaces).set({ cwd: configured }).where(eq(projectWorkspaces.cwd, workspace));
      await db.delete(companySkills).where(eq(companySkills.id, skillId));
      expect(await importFrom(path.join(configured, "skills/example"))).toBe(path.join(configured, "skills/example"));
      const moved = path.join(path.dirname(workspace), "moved");
      await fs.rename(workspace, moved);
      await replace(configured, moved);
      await fs.writeFile(path.join(moved, "skills/example/references/note.md"), "moved note\n");
      await companySkillService(db).refreshInventory(companyId);
      expect((await view("references/note.md")).body.content).toBe("moved note\n");
      expect((await runSkill()).read["references/note.md"]).toBe("moved note\n");
    });
  });

  it("works when the workspace is saved under a link to its folder", async () => {
    const alias = path.join(path.dirname(workspace), "alias");
    await fs.symlink(workspace, alias);
    await db.update(companySkills).set({ sourceLocator: path.join(alias, "skills/example"),
      metadata: { sourceKind: "project_scan", workspaceCwd: alias } }).where(eq(companySkills.id, skillId));
    await db.update(projectWorkspaces).set({ cwd: alias }).where(eq(projectWorkspaces.cwd, workspace));
    await fs.writeFile(path.join(skillDir, "references/note.md"), "updated via alias\n");
    await companySkillService(db).refreshInventory(companyId);
    expect((await view("references/note.md")).body.content).toBe("updated via alias\n");
    expect((await runSkill()).read["references/note.md"]).toBe("updated via alias\n");
  });

  it("keeps a linked skill folder inside the project for a skill imported by its path, but no link to the outside", async () => {
    await fs.symlink("skills", path.join(workspace, "linked"));
    await db.update(companySkills).set({ sourceLocator: path.join(workspace, "linked/example"), metadata: { sourceKind: "local_path" } })
      .where(eq(companySkills.id, skillId));
    await companySkillService(db).refreshInventory(companyId);
    expect((await view("references/note.md")).body.content).toBe("inside note\n");
    await replace(path.join(skillDir, "references/note.md"), path.join(outside, "note.md"));
    await expectPreserved();
  });

  describe("with a project inside the folder of another project", () => {
    let inner: string;
    beforeEach(async () => {
      inner = path.join(workspace, "packages/inner");
      await fs.mkdir(path.join(inner, "skills"), { recursive: true });
      await fs.rename(skillDir, path.join(inner, "skills/example"));
      const [project] = await db.select().from(projects).where(eq(projects.companyId, companyId));
      await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: "Inner", cwd: inner });
      await fs.writeFile(path.join(workspace, "outer.md"), OUTSIDE);
    });

    it.each([
      ["scanned", () => ({ sourceKind: "project_scan", workspaceCwd: inner })],
      ["imported by its path", () => ({ sourceKind: "local_path" })],
    ])("keeps a skill that was %s inside the inner project", async (_place, metadata) => {
      await db.update(companySkills).set({ sourceLocator: path.join(inner, "skills/example"), metadata: metadata() }).where(eq(companySkills.id, skillId));
      expect((await view("references/note.md")).body.content).toBe("inside note\n");
      await replace(path.join(inner, "skills/example/references/note.md"), path.join(workspace, "outer.md"));
      await expectPreserved();
      for (const name of ["references/note.md", "SKILL.md"]) {
        await fs.mkdir(path.join(outside, "skills/example/references"), { recursive: true });
        await fs.writeFile(path.join(outside, "skills/example", name), OUTSIDE);
      }
      await replace(inner, outside);
      await expectPreserved();
    });

    it("refuses a linked skill folder that leads to the outer project", async () => {
      await fs.cp(path.join(inner, "skills/example"), path.join(workspace, "shared/example"), { recursive: true });
      await fs.writeFile(path.join(workspace, "shared/example/references/note.md"), OUTSIDE);
      await fs.symlink(path.join(workspace, "shared"), path.join(inner, "linked"));
      await db.update(companySkills).set({ sourceLocator: path.join(inner, "linked/example"), metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
      await expectPreserved();
    });
  });

  describe("with a link in the outer project that leads to the inner one", () => {
    let inner: string;
    beforeEach(async () => {
      inner = path.join(workspace, "packages/b");
      await fs.mkdir(path.join(inner, "skills"), { recursive: true });
      await fs.rename(skillDir, path.join(inner, "skills/example"));
      await fs.symlink("b", path.join(workspace, "packages/link-to-b"));
      await fs.mkdir(path.join(workspace, "secret/references"), { recursive: true });
      for (const name of ["SKILL.md", "references/note.md"]) await fs.writeFile(path.join(workspace, "secret", name), OUTSIDE);
      const [project] = await db.select().from(projects).where(eq(projects.companyId, companyId));
      await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: "Inner", cwd: inner });
      await db.update(companySkills).set({ sourceLocator: path.join(workspace, "packages/link-to-b/skills/example"), metadata: { sourceKind: "local_path" } })
        .where(eq(companySkills.id, skillId));
      expect((await view("references/note.md")).body.content).toBe("inside note\n");
      actor = admin();
    });

    it.each(["skills/example", "skills"])("uses nothing from the outer project when %s is replaced by a link", async (replaced) => {
      await fs.mkdir(path.join(workspace, "secret/example"), { recursive: true });
      await fs.cp(path.join(workspace, "secret/references"), path.join(workspace, "secret/example/references"), { recursive: true });
      await fs.writeFile(path.join(workspace, "secret/example/SKILL.md"), OUTSIDE);
      await replace(path.join(inner, replaced), path.join(workspace, "secret"));
      await expectPreserved();
      expect((await request(app()).patch(files()).send({ path: "references/note.md", content: "changed" })).status).toBe(422);
      expect(await fs.readFile(path.join(workspace, "secret/references/note.md"), "utf8")).toBe(OUTSIDE);
    });
  });

  it("does not accept a folder as a project only because the inner project was replaced by a link to it", async () => {
    const inner = path.join(workspace, "packages/inner");
    await fs.mkdir(path.dirname(inner), { recursive: true });
    await fs.symlink(outside, inner);
    const [project] = await db.select().from(projects).where(eq(projects.companyId, companyId));
    await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: "Inner", cwd: inner });
    await db.update(companySkills).set({ sourceLocator: outside, metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
    const restore = setHostProcessRestriction(() => true);
    try {
      await expectPreserved();
    } finally {
      restore();
    }
  });

  it("refuses links on import by path and preserves the earlier publication on refresh", async () => {
    const source = path.join(workspace, "skills/other");
    await fs.cp(skillDir, source, { recursive: true });
    await fs.rename(path.join(source, "references"), path.join(workspace, "shared"));
    await fs.symlink("../../shared", path.join(source, "references"));
    actor = admin();
    for (const target of [source, path.join(source, "SKILL.md")]) {
      const response = await request(app()).post(`/api/companies/${companyId}/skills/import`).send({ source: target });
      expect(response.status).toBe(422);
      expect(response.body.error).toContain("contains links: references");
    }
    await db.update(companySkills).set({ sourceLocator: source, metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
    await expectPreserved();
    await fs.rm(path.join(source, "references"));
    await fs.rename(path.join(workspace, "shared"), path.join(source, "references"));
    expect((await request(app()).post(`/api/companies/${companyId}/skills/import`).send({ source })).status).toBe(201);
  });

  it.each(["project_scan", "local_path"])("edits, deletes and prepares a %s skill with one database connection", async (sourceKind) => {
    await db.update(companySkills).set({ metadata: sourceKind === "local_path" ? { sourceKind } : { sourceKind, workspaceCwd: workspace } }).where(eq(companySkills.id, skillId));
    const single = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const service = companySkillService(single);
      await service.updateFile(companyId, skillId, "references/note.md", "edited\n");
      await service.deleteFile(companyId, skillId, { path: "references", target: "folder" });
      await service.refreshInventory(companyId);
      const { key, currentVersionId } = await installation();
      const entries = await service.listRuntimeSkillEntries(companyId, { onlyKeys: new Set([key]) });
      expect(entries).toMatchObject([{ sourceStatus: "available", versionId: currentVersionId }]);
      expect(await fs.readdir(entries[0]!.source)).toEqual(["SKILL.md"]);
      expect(await fs.readdir(skillDir)).toEqual(["SKILL.md"]);
    } finally {
      await single.$client.end({ timeout: 1 });
    }
  }, 30_000);

  it("uses the saved text of a local skill outside every project when only sandboxes may run", async () => {
    await db.update(companySkills).set({ sourceLocator: outside, metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
    const reset = setHostProcessRestriction(() => true);
    try {
      await expectPreserved();
    } finally {
      reset();
    }
  });

  it.each(["local_path", "project_scan"])("does not grant %s access to another company's project via metadata", async sourceKind => {
    const sourceLocator = path.join(otherWorkspace, "skills/example");
    await fs.writeFile(path.join(sourceLocator, "references/note.md"), OUTSIDE);
    await db.update(companySkills).set({ sourceLocator, metadata: { sourceKind, workspaceCwd: otherWorkspace } })
      .where(eq(companySkills.id, skillId));
    await expectPreserved();
    actor = admin();
    expect((await request(app()).patch(files()).send({ path: "references/note.md", content: "edited\n" })).status).toBe(422);
    expect(await fs.readFile(path.join(sourceLocator, "references/note.md"), "utf8")).toBe(OUTSIDE);
  });

  it("refuses a local skill outside every project even when host processes are allowed", async () => {
    await replace(path.join(outside, "references/note.md"), path.join(outside, "note.md"));
    await db.update(companySkills).set({ sourceLocator: outside, metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
    await expectPreserved();
  });
});
