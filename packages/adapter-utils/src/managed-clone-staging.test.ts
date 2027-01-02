import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disposeGitWorkspaceSnapshot,
  listNonCheckoutProjectRepositoryPaths,
  listProjectRepositoryStagingPaths,
  readGitWorkspaceSnapshot,
  type GitWorkspaceSnapshot,
} from "./git-workspace-sync.js";
import {
  prepareSandboxManagedRuntime,
  type SandboxManagedRuntimeClient,
  type SandboxSyncOperation,
  type SandboxSyncResult,
} from "./sandbox-managed-runtime.js";
import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";
import {
  buildSshEnvLabFixtureConfig,
  getSshEnvLabSupport,
  listLocalProjectRepositories,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  startSshEnvLabFixture,
  stopSshEnvLabFixture,
} from "./ssh.js";
import { workspacePaths } from "./workspace-manifest.js";

const execFile = promisify(execFileCallback);
const STAGING_PATH = ".paperclip-repositories/backend.clone-Ab12Cd";

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", ["-C", cwd, ...args], { maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}

async function createRepo(cwd: string, contents: string): Promise<void> {
  await mkdir(cwd, { recursive: true });
  await git(cwd, ["init", "-b", "main"]);
  await git(cwd, ["config", "user.name", "Paperclip Test"]);
  await git(cwd, ["config", "user.email", "test@paperclip.dev"]);
  await writeFile(path.join(cwd, "README.md"), contents);
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "-m", contents]);
}

function makeFilesystemClient(): SandboxManagedRuntimeClient {
  const client: SandboxManagedRuntimeClient = {
    makeDir: async (remotePath) => {
      await mkdir(remotePath, { recursive: true });
    },
    writeFile: async (remotePath, bytes) => {
      await mkdir(path.dirname(remotePath), { recursive: true });
      await writeFile(remotePath, Buffer.from(bytes));
    },
    readFile: async (remotePath) => await readFile(remotePath),
    listFiles: async (remotePath) => {
      const entries = await readdir(remotePath, { withFileTypes: true }).catch(() => []);
      return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort((left, right) => left.localeCompare(right));
    },
    remove: async (remotePath) => {
      await rm(remotePath, { recursive: true, force: true });
    },
    run: async (command) => {
      await execFile("sh", ["-c", command], { maxBuffer: 32 * 1024 * 1024 });
    },
  };
  client.syncIn = async (operations: SandboxSyncOperation[]): Promise<SandboxSyncResult> => {
    const resultOperations: SandboxSyncResult["operations"] = [];
    for (const operation of operations) {
      let filesTransferred = 0;
      let bytesTransferred = 0;
      for (const mapping of operation.files) {
        const bytes = await readFile(mapping.sourcePath);
        await mkdir(path.posix.dirname(mapping.targetPath), { recursive: true });
        await writeFile(mapping.targetPath, bytes);
        filesTransferred += 1;
        bytesTransferred += bytes.byteLength;
      }
      for (const command of operation.postUploadCommands ?? []) {
        await execFile("sh", ["-c", command.command], { maxBuffer: 32 * 1024 * 1024 });
      }
      resultOperations.push({ operationId: operation.operationId, filesTransferred, bytesTransferred });
    }
    return { operations: resultOperations };
  };
  return client;
}

describe("interrupted managed clone staging", () => {
  const cleanupDirs: string[] = [];
  const snapshots: GitWorkspaceSnapshot[] = [];

  afterEach(async () => {
    for (const snapshot of snapshots.splice(0)) await disposeGitWorkspaceSnapshot(snapshot);
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function createWorkspace(prefix: string): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(root);
    const local = path.join(root, "local");
    await createRepo(local, "frontend");
    await createRepo(path.join(local, ".paperclip-repositories/backend"), "backend");
    await writeFile(path.join(local, ".git/info/exclude"), ".paperclip-repositories/\n");
    await mkdir(path.join(local, STAGING_PATH, ".git"), { recursive: true });
    await writeFile(path.join(local, STAGING_PATH, "partial.txt"), "interrupted clone");
    return local;
  }

  it("skips the staging directory when reading nested repositories", async () => {
    const local = await createWorkspace("paperclip-clone-staging-snapshot-");

    const snapshot = await readGitWorkspaceSnapshot(local);
    if (snapshot) snapshots.push(snapshot);

    expect(snapshot?.repositories?.map((entry) => entry.path)).toEqual([".paperclip-repositories/backend"]);
    const paths = [
      ...workspacePaths(snapshot!.overlayPaths),
      ...workspacePaths(snapshot!.deletedPaths),
      ...workspacePaths(snapshot!.ignoredPaths),
    ];
    expect(paths.some((entry) => entry.includes(".clone-"))).toBe(false);
    expect(await listProjectRepositoryStagingPaths(local)).toEqual([STAGING_PATH]);
    expect(await listLocalProjectRepositories(local)).toEqual([".paperclip-repositories/backend"]);
  });

  it("still rejects an unexpected entry in the nested repositories directory", async () => {
    const local = await createWorkspace("paperclip-clone-staging-invalid-");
    await mkdir(path.join(local, ".paperclip-repositories/backend.backup"));

    await expect(readGitWorkspaceSnapshot(local)).rejects.toThrow("Invalid project repository directory");
    await expect(listLocalProjectRepositories(local)).rejects.toThrow("Invalid project repository directory");
  });

  it("neither ships nor deletes the staging directory during a sandbox round trip", async () => {
    const local = await createWorkspace("paperclip-clone-staging-sandbox-");
    const remote = path.join(path.dirname(local), "remote");
    const backend = ".paperclip-repositories/backend";

    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "clone-staging", remoteCwd: remote, timeoutMs: 30_000, apiKey: null },
      client: makeFilesystemClient(),
      adapterKey: "test",
      workspaceLocalDir: local,
    });

    expect(await readFile(path.join(remote, backend, "README.md"), "utf8")).toBe("backend");
    await expect(stat(path.join(remote, STAGING_PATH))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(path.join(remote, backend, "README.md"), "updated backend");
    await prepared.restoreWorkspace();
    expect(await readFile(path.join(local, backend, "README.md"), "utf8")).toBe("updated backend");
    expect(await readFile(path.join(local, STAGING_PATH, "partial.txt"), "utf8")).toBe("interrupted clone");
  }, 30_000);

  it("neither ships nor deletes the staging directory during an SSH round trip without completed repositories", async () => {
    const support = await getSshEnvLabSupport();
    if (!support.supported) return;
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-clone-staging-ssh-"));
    cleanupDirs.push(root);
    const local = path.join(root, "local");
    await createRepo(local, "frontend");
    await writeFile(path.join(local, ".git/info/exclude"), ".paperclip-repositories/\n");
    await mkdir(path.join(local, STAGING_PATH, ".git"), { recursive: true });
    await writeFile(path.join(local, STAGING_PATH, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(local, STAGING_PATH, "partial.txt"), "interrupted clone");

    const fixtureRoot = path.join(root, "fixture");
    await mkdir(fixtureRoot, { recursive: true });
    const fixture = await startSshEnvLabFixture({ statePath: path.join(fixtureRoot, "state.json") });
    try {
      const config = await buildSshEnvLabFixtureConfig(fixture);
      const prepared = await prepareRemoteManagedRuntime({
        spec: { ...config, remoteCwd: fixture.workspaceDir },
        runId: "clone-staging",
        adapterKey: "test",
        workspaceLocalDir: local,
      });
      const remoteStaging = path.posix.join(prepared.workspaceRemoteDir, STAGING_PATH);
      const listing = await runSshCommand(config, `if [ -e ${JSON.stringify(remoteStaging)} ]; then echo present; else echo absent; fi`);
      expect(listing.stdout.trim()).toBe("absent");
      await runSshCommand(config, `printf "updated frontend" > ${JSON.stringify(path.posix.join(prepared.workspaceRemoteDir, "README.md"))}`);

      await prepared.restoreWorkspace();

      expect(await readFile(path.join(local, "README.md"), "utf8")).toBe("updated frontend");
      expect(await readFile(path.join(local, STAGING_PATH, "partial.txt"), "utf8")).toBe("interrupted clone");
      expect(await readFile(path.join(local, STAGING_PATH, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    } finally {
      await stopSshEnvLabFixture(fixture);
    }
  }, 60_000);

  it("skips a plain folder when reading nested repositories and warns", async () => {
    const local = await createWorkspace("paperclip-plain-folder-snapshot-");
    await mkdir(path.join(local, ".paperclip-repositories/notes"), { recursive: true });
    await writeFile(path.join(local, ".paperclip-repositories/notes/todo.txt"), "notes");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const snapshot = await readGitWorkspaceSnapshot(local);
      if (snapshot) snapshots.push(snapshot);
      expect(snapshot?.repositories?.map((entry) => entry.path)).toEqual([".paperclip-repositories/backend"]);
      const paths = [
        ...workspacePaths(snapshot!.overlayPaths),
        ...workspacePaths(snapshot!.deletedPaths),
        ...workspacePaths(snapshot!.ignoredPaths),
      ];
      expect(paths.some((entry) => entry.includes("notes"))).toBe(false);
      expect(await listNonCheckoutProjectRepositoryPaths(local)).toEqual([".paperclip-repositories/notes"]);
      expect(await listLocalProjectRepositories(local)).toEqual([".paperclip-repositories/backend"]);
      expect(warn.mock.calls.flat().join("\n")).toContain(".paperclip-repositories/notes");
    } finally {
      warn.mockRestore();
    }
  });

  it("still throws for a real checkout whose Git state cannot be read", async () => {
    const local = await createWorkspace("paperclip-plain-folder-empty-repo-");
    await mkdir(path.join(local, ".paperclip-repositories/empty"), { recursive: true });
    await git(path.join(local, ".paperclip-repositories/empty"), ["init", "-b", "main"]);
    expect(await listNonCheckoutProjectRepositoryPaths(local)).toEqual([]);
    expect(await listLocalProjectRepositories(local)).toEqual([
      ".paperclip-repositories/backend",
      ".paperclip-repositories/empty",
    ]);
    await expect(readGitWorkspaceSnapshot(local)).rejects.toThrow();
  });

  it("neither ships nor deletes a plain folder during a sandbox round trip", async () => {
    const local = await createWorkspace("paperclip-plain-folder-sandbox-");
    const remote = path.join(path.dirname(local), "remote");
    const backend = ".paperclip-repositories/backend";
    const notes = ".paperclip-repositories/notes";
    await mkdir(path.join(local, notes), { recursive: true });
    await writeFile(path.join(local, notes, "todo.txt"), "host notes");
    const progress: string[] = [];

    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "plain-folder", remoteCwd: remote, timeoutMs: 30_000, apiKey: null },
      client: makeFilesystemClient(),
      adapterKey: "test",
      workspaceLocalDir: local,
      onProgress: (line) => { progress.push(line); },
    });

    expect(await readFile(path.join(remote, backend, "README.md"), "utf8")).toBe("backend");
    await expect(stat(path.join(remote, notes))).rejects.toMatchObject({ code: "ENOENT" });
    expect(progress.join("")).toContain(notes);
    await writeFile(path.join(remote, backend, "README.md"), "updated backend");
    await mkdir(path.join(remote, notes), { recursive: true });
    await writeFile(path.join(remote, notes, "todo.txt"), "remote notes");
    await prepared.restoreWorkspace();
    expect(await readFile(path.join(local, backend, "README.md"), "utf8")).toBe("updated backend");
    expect(await readFile(path.join(local, notes, "todo.txt"), "utf8")).toBe("host notes");
  }, 30_000);

  it("still copies a plain folder in a directory sync of a non-Git workspace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-plain-folder-directory-"));
    cleanupDirs.push(root);
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(path.join(local, ".paperclip-repositories/notes"), { recursive: true });
    await writeFile(path.join(local, "README.md"), "plain workspace");
    await writeFile(path.join(local, ".paperclip-repositories/notes/todo.txt"), "notes");

    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "plain-folder-directory", remoteCwd: remote, timeoutMs: 30_000, apiKey: null },
      client: makeFilesystemClient(),
      adapterKey: "test",
      workspaceLocalDir: local,
    });

    expect(await readFile(path.join(remote, ".paperclip-repositories/notes/todo.txt"), "utf8")).toBe("notes");
    await prepared.restoreWorkspace();
    expect(await readFile(path.join(local, ".paperclip-repositories/notes/todo.txt"), "utf8")).toBe("notes");
  }, 30_000);

  it("neither ships nor deletes a plain folder during an SSH round trip without completed repositories", async () => {
    const support = await getSshEnvLabSupport();
    if (!support.supported) return;
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-plain-folder-ssh-"));
    cleanupDirs.push(root);
    const local = path.join(root, "local");
    await createRepo(local, "frontend");
    await writeFile(path.join(local, ".git/info/exclude"), ".paperclip-repositories/\n");
    const notes = ".paperclip-repositories/notes";
    await mkdir(path.join(local, notes), { recursive: true });
    await writeFile(path.join(local, notes, "todo.txt"), "host notes");
    const progress: string[] = [];

    const fixtureRoot = path.join(root, "fixture");
    await mkdir(fixtureRoot, { recursive: true });
    const fixture = await startSshEnvLabFixture({ statePath: path.join(fixtureRoot, "state.json") });
    try {
      const config = await buildSshEnvLabFixtureConfig(fixture);
      const prepared = await prepareRemoteManagedRuntime({
        spec: { ...config, remoteCwd: fixture.workspaceDir },
        runId: "plain-folder",
        adapterKey: "test",
        workspaceLocalDir: local,
        onProgress: (line) => { progress.push(line); },
      });
      const remoteNotes = path.posix.join(prepared.workspaceRemoteDir, notes);
      const listing = await runSshCommand(config, `if [ -e ${JSON.stringify(remoteNotes)} ]; then echo present; else echo absent; fi`);
      expect(listing.stdout.trim()).toBe("absent");
      expect(progress.join("")).toContain(notes);
      await runSshCommand(config, `printf "updated frontend" > ${JSON.stringify(path.posix.join(prepared.workspaceRemoteDir, "README.md"))}`);

      await prepared.restoreWorkspace();

      expect(await readFile(path.join(local, "README.md"), "utf8")).toBe("updated frontend");
      expect(await readFile(path.join(local, notes, "todo.txt"), "utf8")).toBe("host notes");
    } finally {
      await stopSshEnvLabFixture(fixture);
    }
  }, 60_000);

  it("keeps parent-tracked plain-folder files out of a sandbox round trip", async () => {
    const local = await createWorkspace("paperclip-plain-folder-tracked-sandbox-");
    const remote = path.join(path.dirname(local), "remote");
    const notes = ".paperclip-repositories/notes";
    await mkdir(path.join(local, notes), { recursive: true });
    await writeFile(path.join(local, notes, "todo.txt"), "host notes");
    await git(local, ["add", "-f", `${notes}/todo.txt`]);
    await git(local, ["commit", "-m", "track plain folder"]);

    const prepared = await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "plain-folder-tracked", remoteCwd: remote, timeoutMs: 30_000, apiKey: null },
      client: makeFilesystemClient(),
      adapterKey: "test",
      workspaceLocalDir: local,
    });

    await expect(stat(path.join(remote, notes, "todo.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await prepared.restoreWorkspace();
    expect(await readFile(path.join(local, notes, "todo.txt"), "utf8")).toBe("host notes");
  }, 30_000);

  it("neither ships nor deletes a parent-tracked plain folder in a direct SSH round trip", async () => {
    const support = await getSshEnvLabSupport();
    if (!support.supported) return;
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-plain-folder-direct-ssh-"));
    cleanupDirs.push(root);
    const local = path.join(root, "local");
    await createRepo(local, "frontend");
    await writeFile(path.join(local, ".git/info/exclude"), ".paperclip-repositories/\n");
    const notes = ".paperclip-repositories/notes";
    await mkdir(path.join(local, notes), { recursive: true });
    await writeFile(path.join(local, notes, "todo.txt"), "host notes");
    await git(local, ["add", "-f", `${notes}/todo.txt`]);
    await git(local, ["commit", "-m", "track plain folder"]);

    const fixtureRoot = path.join(root, "fixture");
    await mkdir(fixtureRoot, { recursive: true });
    const fixture = await startSshEnvLabFixture({ statePath: path.join(fixtureRoot, "state.json") });
    try {
      const config = await buildSshEnvLabFixtureConfig(fixture);
      await prepareWorkspaceForSshExecution({
        spec: { ...config, remoteCwd: fixture.workspaceDir },
        localDir: local,
        remoteDir: fixture.workspaceDir,
      });
      const remoteNotes = path.posix.join(fixture.workspaceDir, notes);
      const listing = await runSshCommand(config, `if [ -e ${JSON.stringify(remoteNotes)} ]; then echo present; else echo absent; fi`);
      expect(listing.stdout.trim()).toBe("absent");
      await runSshCommand(config, `printf "updated frontend" > ${JSON.stringify(path.posix.join(fixture.workspaceDir, "README.md"))}`);

      await restoreWorkspaceFromSshExecution({
        spec: { ...config, remoteCwd: fixture.workspaceDir },
        localDir: local,
        remoteDir: fixture.workspaceDir,
      });

      expect(await readFile(path.join(local, "README.md"), "utf8")).toBe("updated frontend");
      expect(await readFile(path.join(local, notes, "todo.txt"), "utf8")).toBe("host notes");
    } finally {
      await stopSshEnvLabFixture(fixture);
    }
  }, 60_000);
});
