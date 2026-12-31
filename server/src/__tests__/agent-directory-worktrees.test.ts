import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { agents, authUsers, closeFileStorageDb, companies, companyMemberships, createDb, environmentLeases, environments, heartbeatRuns, principalPermissionGrants } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentInstructionWorkingCopyService } from "../services/agent-instruction-working-copies.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (file: string, args: string[], options: Parameters<typeof actual.spawn>[2]) =>
      file === "ssh" ? actual.spawn("sh", ["-c", args.at(-1)!], options) : actual.spawn(file, args, options),
    execFile: Object.assign((file: string, args: string[], options: object, callback: Parameters<typeof actual.execFile>[3]) =>
      file === "ssh" ? actual.execFile("sh", ["-c", args.at(-1)!], options, callback) : actual.execFile(file, args, options, callback), actual.execFile),
  };
});

const support = await getEmbeddedPostgresTestSupport();

const execute = (command: string, args: string[], cwd?: string) => new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
  execFile(command, args, { cwd, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
    const code = (error as { code?: unknown } | null)?.code;
    resolve({ exitCode: error ? typeof code === "number" ? code : 1 : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});
const git = async (...args: string[]) => {
  const result = await execute("git", ["-c", "user.name=Example", "-c", "user.email=example@example.test", ...args]);
  expect(result.stderr && result.exitCode ? result.stderr : "").toBe("");
  return result.stdout.trim();
};

const runner: CommandManagedRuntimeRunner = {
  execute: async (input) => {
    const args = [...(input.args ?? [])];
    if (input.stdin != null) {
      const file = path.join(os.tmpdir(), `agent-directory-worktrees-${randomUUID()}`);
      await fs.writeFile(file, input.stdin);
      args[1] = `(${args[1]}) < '${file}'`;
      const result = await execute(input.command, args, input.cwd);
      await fs.rm(file);
      return { ...result, signal: null, timedOut: false, pid: null, startedAt: new Date().toISOString() };
    }
    return { ...await execute(input.command, args, input.cwd), signal: null, timedOut: false, pid: null, startedAt: new Date().toISOString() };
  },
};

describe.skipIf(!support.supported)("Git worktrees in the folder of an agent", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string, companyId: string, agentId: string, userId: string, root: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-directory-worktrees-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    if (db) { await closeFileStorageDb(db, 1); await db.$client.end({ timeout: 1 }); }
    await database?.cleanup();
  });
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-directory-worktrees-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    companyId = randomUUID(); agentId = randomUUID(); userId = randomUUID();
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Owner", adapterConfig: {} });
    await db.insert(companies).values({ id: companyId, name: "Worktrees", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({ id: userId, name: "Editor", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: "AGENTS.md" } });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member" },
    ]);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId, permissionKey: "agents:configure", scope: { agentIds: [agentId] } });
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "AGENTS.md"), "# Policy\n");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await execute("chmod", ["-R", "u+w", home]);
    await fs.rm(home, { recursive: true, force: true });
  });

  async function start(transport: "sandbox" | "ssh", failNotices = false) {
    const environmentId = randomUUID(), leaseId = randomUUID(), runId = randomUUID();
    const remoteCwd = path.join(home, `remote-${runId}`);
    await fs.mkdir(remoteCwd, { recursive: true });
    await db.insert(environments).values({ id: environmentId, name: `Example ${environmentId}`, driver: transport });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId });
    await db.insert(environmentLeases).values({ id: leaseId, companyId, environmentId, heartbeatRunId: runId, provider: transport === "ssh" ? "ssh" : "daytona", providerLeaseId: runId });
    const target = transport === "sandbox" ? { kind: "remote" as const, transport, environmentId, leaseId, remoteCwd, runner }
      : { kind: "remote" as const, transport, environmentId, leaseId, remoteCwd, spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd,
        remoteWorkspacePath: remoteCwd, privateKey: null, knownHosts: null, strictHostKeyChecking: false } };
    const notices: string[] = [];
    const copies = agentInstructionWorkingCopyService(db);
    const copy = (await copies.prepare({ companyId, agentId, runId, cwd: home, target, onNotice: async (message) => { notices.push(message); if (failNotices) throw new Error("no log"); } }))!;
    expect(copy.state).toBe("prepared");
    const save = async () => expect((await copies.collectStopped({ companyId, runId, target }))).toMatchObject({ state: "saved", errorCode: null });
    return { directory: copy.executionRoot, remoteCwd, notices, save };
  }
  const prune = async (directory: string) => {
    await git("-C", path.join(directory, "project"), "worktree", "prune");
    expect(await git("-C", path.join(directory, "project"), "worktree", "list")).toContain(path.join(directory, "tree"));
    return await git("-C", path.join(directory, "tree"), "log", "-1", "--format=%s");
  };

  it.each(["sandbox", "ssh"] as const)("keep working on the server and in the next run, also after a prune (%s)", async (transport) => {
    const first = await start(transport);
    await git("init", "-q", "-b", "main", path.join(first.directory, "project"));
    await git("-C", path.join(first.directory, "project"), "commit", "-q", "--allow-empty", "-m", "first");
    await git("-C", path.join(first.directory, "project"), "worktree", "add", "-q", "-b", "other", path.join(first.directory, "tree"));
    await git("-C", path.join(first.directory, "tree"), "commit", "-q", "--allow-empty", "-m", "first in tree");
    await first.save();
    await fs.rm(first.remoteCwd, { recursive: true });
    const second = await start(transport);
    await fs.rename(root, `${root}-away`);
    expect(await prune(second.directory)).toBe("first in tree");
    await fs.rename(`${root}-away`, root);
    expect(second.notices).toEqual([]);
  }, 60_000);

  it.each((["sandbox", "ssh"] as const).flatMap((transport) => [false, true].map((failNotices) => ({ transport, failNotices }))))("keep the local hooks, and the run says which changes stay out ($transport, the log fails: $failNotices)", async ({ transport, failNotices }) => {
    const run = await start(transport, failNotices);
    await git("init", "-q", "--template=", path.join(run.directory, "project"));
    await fs.mkdir(path.join(run.directory, "project/.git/hooks"));
    await fs.writeFile(path.join(run.directory, "project/.git/hooks/pre-commit"), "example");
    await fs.writeFile(path.join(run.directory, "project/notes.txt"), "notes");
    await run.save();
    expect(await fs.readFile(path.join(root, "project/notes.txt"), "utf8")).toBe("notes");
    await expect(fs.lstat(path.join(root, "project/.git/hooks"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(run.notices).toEqual([expect.stringContaining('"project/.git/hooks"')]);
  }, 60_000);

  it.each((["sandbox", "ssh"] as const).flatMap((transport) => ["before the run", "also in the run"].map((when) => ({ transport, when }))))("save changes in a folder that is read-only $when ($transport)", async ({ transport, when }) => {
    const locked = path.join(root, "library/locked");
    await fs.mkdir(locked, { recursive: true });
    for (const name of ["changed", "deleted"]) await fs.writeFile(path.join(locked, name), "before");
    await fs.chmod(locked, 0o555);
    const run = await start(transport);
    const directory = path.join(run.directory, "library/locked");
    await fs.chmod(directory, 0o755);
    await fs.writeFile(path.join(directory, "changed"), "after");
    await fs.writeFile(path.join(directory, "added"), "after");
    await fs.rm(path.join(directory, "deleted"));
    if (when === "also in the run") await fs.chmod(directory, 0o555);
    await fs.writeFile(path.join(run.directory, "zebra.txt"), "after");
    await run.save();
    expect((await fs.readdir(locked)).sort()).toEqual(["added", "changed"]);
    for (const file of [path.join(locked, "changed"), path.join(locked, "added"), path.join(root, "zebra.txt")]) expect(await fs.readFile(file, "utf8")).toBe("after");
    expect((await fs.stat(locked)).mode & 0o777).toBe(0o555);
    expect(run.notices).toEqual([]);
    expect((await execute("find", [home, "-name", "zebra.txt", "-not", "-path", `${run.remoteCwd}/*`])).stdout.trim().split("\n")).toEqual([path.join(root, "zebra.txt")]);
    const second = await start(transport);
    expect(await fs.readFile(path.join(second.directory, "library/locked/changed"), "utf8")).toBe("after");
  }, 60_000);

  it.each((["sandbox", "ssh"] as const).flatMap((transport) => (["file", "folder"] as const).map((kind) => ({ transport, kind }))))("do not stop a start when a path $kind is read-only ($transport)", async ({ transport, kind }) => {
    const pathOf = (directory: string, name: string) => path.join(directory, `project/.git/worktrees/${name}/gitdir`);
    for (const name of ["first", "second"]) {
      await fs.mkdir(path.dirname(pathOf(root, name)), { recursive: true });
      await fs.writeFile(pathOf(root, name), `/earlier/${name}/.git\n`);
      await fs.mkdir(path.join(root, name));
      await fs.writeFile(path.join(root, name, ".git"), `gitdir: ../project/.git/worktrees/${name}\n`);
    }
    await fs.chmod(pathOf(root, "first"), 0o444);
    if (kind === "folder") await fs.chmod(path.dirname(pathOf(root, "first")), 0o555);
    const run = await start(transport);
    expect(await fs.readFile(pathOf(run.directory, "first"), "utf8")).toBe("/earlier/first/.git\n");
    expect(await fs.readFile(pathOf(run.directory, "second"), "utf8")).toBe(`${run.directory}/second/.git\n`);
    expect(run.notices).toHaveLength(1);
    expect(run.notices[0]).not.toContain(home);
    if (kind === "folder") return;
    await fs.chmod(pathOf(run.directory, "first"), 0o644);
    await fs.writeFile(pathOf(run.directory, "first"), "changed\n");
    await run.save();
    expect(await fs.readFile(pathOf(root, "first"), "utf8")).toBe("changed\n");
  }, 60_000);
});
