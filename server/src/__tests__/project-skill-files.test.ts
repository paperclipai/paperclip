import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTarballFromDirectory } from "@paperclipai/adapter-utils/sandbox-managed-runtime";
import { agents, companies, companyMemberships, companySkills, createDb, projects, projectWorkspaces } from "@paperclipai/db";
import { prepareClaudePromptBundle } from "../../../packages/adapters/claude-local/src/server/prompt-cache.js";
import { errorHandler } from "../middleware/index.js";
import { companySkillRoutes } from "../routes/company-skills.js";
import { companySkillService } from "../services/company-skills.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const OUTSIDE = "MADE-UP OUTSIDE TEXT";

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
  let left: string[];
  const previous = { home: process.env.PAPERCLIP_HOME, instance: process.env.PAPERCLIP_INSTANCE_ID };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("project-skill-files-");
    db = createDb(tempDb.connectionString);
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "project-skill-files-")));
    process.env.PAPERCLIP_HOME = path.join(root, "home");
    process.env.PAPERCLIP_INSTANCE_ID = "default";
  }, 120_000);

  afterAll(async () => {
    if (previous.home === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previous.home;
    if (previous.instance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = previous.instance;
    await tempDb?.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function addCompany(cwd: string) {
    const [company, project, workspaceId, agent] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await fs.mkdir(path.join(cwd, "skills/example/references"), { recursive: true });
    await fs.writeFile(path.join(cwd, "skills/example/SKILL.md"), "---\nname: Example\n---\ninside\n");
    await fs.writeFile(path.join(cwd, "skills/example/references/note.md"), "inside note\n");
    await fs.writeFile(path.join(cwd, "shared.md"), "shared note\n");
    await db.insert(companies).values({ id: company, name: "Example", issuePrefix: `T${company.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(projects).values({ id: project, companyId: company, name: "Example" });
    await db.insert(projectWorkspaces).values({ id: workspaceId, companyId: company, projectId: project, name: "Primary", cwd, isPrimary: true });
    await db.insert(agents).values({ id: agent, companyId: company, name: "Agent", role: "engineer", adapterType: "claude_local", adapterConfig: {} });
    await db.insert(companyMemberships).values({ companyId: company, principalType: "user", principalId: "member", status: "active", membershipRole: "member" });
    return { company, project, agent };
  }

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    server.use("/api", companySkillRoutes(db));
    server.use(errorHandler);
    return server;
  }

  const files = () => `/api/companies/${companyId}/skills/${skillId}/files`;
  const view = (name: string) => request(app()).get(files()).query({ path: name });
  const member = () => ({ type: "board", userId: "member", source: "session", isInstanceAdmin: false, companyIds: [companyId],
    memberships: [{ companyId, status: "active", membershipRole: "member" }] });
  const admin = () => ({ type: "board", userId: "local-board", source: "local_implicit", companyIds: [companyId], isInstanceAdmin: false });

  async function runSkill(snapshotLatest = true) {
    left = [];
    const entries = await companySkillService(db).listRuntimeSkillEntries(companyId, {
      snapshotLatest, onlyKeys: new Set([(await db.select().from(companySkills).where(eq(companySkills.id, skillId)))[0]!.key]),
      onFilesLeftOut: async (message: string) => { left.push(message); },
    } as Parameters<ReturnType<typeof companySkillService>["listRuntimeSkillEntries"]>[1]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceStatus: "available" });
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

  const replace = async (target: string, link: string) => {
    await fs.rm(target, { recursive: true, force: true });
    await fs.symlink(link, target);
  };
  const LINKS: Array<[string, string, () => Promise<void>]> = [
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

  it.each(LINKS)("does not show a file when %s leads outside the project, for a member and an agent", async (place, file, link) => {
    expect((await view(file)).body.content).toContain("inside");
    await link();
    for (const current of [member(), { type: "agent", agentId, companyId, source: "agent_key" }]) {
      actor = current;
      const response = await view(file);
      expect(JSON.stringify(response.body)).not.toContain(OUTSIDE);
      expect(response.status).toBe(422);
      expect(response.body.error).toContain("points outside the project");
    }
  });

  it("keeps a skill within its own company", async () => {
    await replace(path.join(skillDir, "references"), path.join(otherWorkspace, "skills/example/references"));
    const response = await view("references/note.md");
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).not.toContain("inside note");
  });

  it.each(LINKS)("leaves the file out of a run and says so when %s leads outside", async (_place, _file, link) => {
    await link();
    const { read, entry } = await runSkill();
    expect(JSON.stringify(read)).not.toContain(OUTSIDE);
    expect(read["SKILL.md"]).toContain("inside");
    const bundle = await prepareClaudePromptBundle({ companyId, skills: [entry], instructionsContents: null, onLog: async () => {} });
    const archivePath = path.join(path.dirname(workspace), "upload.tar");
    await createTarballFromDirectory({ localDir: bundle.rootDir, archivePath, followSymlinks: true });
    const upload = execFileSync("tar", ["-xOf", archivePath], { encoding: "utf8" });
    expect(upload).toContain("inside");
    expect(upload).not.toContain(OUTSIDE);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain("outside the project");
  });

  it.each(LINKS)("hands out a folder without outside files when no version is saved and %s leads outside", async (_place, _file, link) => {
    await link();
    const entries = await companySkillService(db).listRuntimeSkillEntries(companyId, {});
    for (const entry of entries.filter(({ key, sourceStatus }) => key.includes("example") && sourceStatus === "available")) {
      for (const name of ["SKILL.md", "references/note.md"]) {
        expect(await fs.readFile(path.join(entry.source, name), "utf8").catch(() => "")).not.toContain(OUTSIDE);
      }
    }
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

  it("uses the skill folder itself when it has no links, and one saved version", async () => {
    const { source } = await runSkill(false);
    expect(source).toBe(skillDir);
    const first = await runSkill();
    expect(first.read["references/note.md"]).toBe("inside note\n");
    expect((await runSkill()).source).toBe(first.source);
    expect(left).toEqual([]);
  });

  it("edits, adds and deletes ordinary files as before", async () => {
    actor = admin();
    expect((await request(app()).patch(files()).send({ path: "references/note.md", content: "edited\n" })).body.content).toBe("edited\n");
    expect((await request(app()).patch(files()).send({ path: "references/deep/new.md", content: "new\n" })).status).toBe(200);
    expect((await request(app()).delete(files()).send({ path: "references/deep", target: "folder" })).status).toBe(200);
    expect(await fs.readdir(path.join(skillDir, "references"))).toEqual(["note.md"]);
  });

  it("still refuses outside files when the saved workspace folder is no longer there", async () => {
    await replace(path.join(skillDir, "references/note.md"), path.join(outside, "note.md"));
    await db.update(companySkills).set({ metadata: { sourceKind: "project_scan", workspaceCwd: path.join(root, "moved") } }).where(eq(companySkills.id, skillId));
    expect((await view("references/note.md")).status).toBe(422);
    expect(JSON.stringify((await runSkill()).read)).not.toContain(OUTSIDE);
  });

  it("works when the workspace is saved under a link to its folder", async () => {
    const alias = path.join(path.dirname(workspace), "alias");
    await fs.symlink(workspace, alias);
    await db.update(companySkills).set({ sourceLocator: path.join(alias, "skills/example"),
      metadata: { sourceKind: "project_scan", workspaceCwd: alias } }).where(eq(companySkills.id, skillId));
    expect((await view("references/note.md")).body.content).toBe("inside note\n");
    expect((await runSkill()).read["references/note.md"]).toBe("inside note\n");
  });

  it("keeps a linked skill folder inside the project for a skill imported by its path, but no link to the outside", async () => {
    await fs.symlink("skills", path.join(workspace, "linked"));
    await db.update(companySkills).set({ sourceLocator: path.join(workspace, "linked/example"), metadata: { sourceKind: "local_path" } })
      .where(eq(companySkills.id, skillId));
    expect((await view("references/note.md")).body.content).toBe("inside note\n");
    await replace(path.join(skillDir, "references/note.md"), path.join(outside, "note.md"));
    expect((await view("references/note.md")).status).toBe(422);
    expect(JSON.stringify((await runSkill()).read)).not.toContain(OUTSIDE);
  });

  it("does not change a local skill outside every project", async () => {
    await replace(path.join(outside, "references/note.md"), path.join(outside, "note.md"));
    await db.update(companySkills).set({ sourceLocator: outside, metadata: { sourceKind: "local_path" } }).where(eq(companySkills.id, skillId));
    expect((await view("references/note.md")).body.content).toBe(`${OUTSIDE}\n`);
  });
});
