import { execFile, spawn } from "node:child_process";
import { createWriteStream, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const download = vi.hoisted(() => ({ onStart: () => {} }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
      if (file !== "ssh") return actual.spawn(file, args, options);
      if (args.at(-1)!.includes("tar ")) download.onStart();
      return actual.spawn("sh", ["-c", args.at(-1)!], options);
    }),
    execFile: vi.fn((file: string, args: string[], options: object, callback: Parameters<typeof actual.execFile>[3]) =>
      file === "ssh"
        ? actual.execFile("sh", ["-c", args.at(-1)!], options, callback)
        : actual.execFile(file, args, options, callback)),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: vi.fn((...args: Parameters<typeof actual.createWriteStream>) => {
      const sink = actual.createWriteStream(...args);
      const write = sink._write.bind(sink);
      const writev = sink._writev!.bind(sink);
      sink._write = (...writeArgs) => { setTimeout(() => write(...writeArgs), 2); };
      sink._writev = (...writeArgs) => { setTimeout(() => writev(...writeArgs), 2); };
      return sink;
    }),
  };
});

import { readGitWorkspaceSnapshot } from "./git-workspace-sync.js";
import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";
import { prepareWorkspaceForSshExecution, restoreWorkspaceFromSshExecution } from "./ssh.js";
import { captureDirectorySnapshot } from "./workspace-restore-merge.js";

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  download.onStart = () => {};
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("SSH git export", () => {
  it.each(["exit", "source", "sink"] as const)("rejects an export on %s failure", async (failure) => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const error = new Error("transfer failed");
    vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => {
      const child = actual.spawn("sh", ["-c", failure === "exit" ? "printf 'export failed' >&2; exit 7" : "printf payload"], options);
      if (failure === "source") queueMicrotask(() => child.stdout!.destroy(error));
      return child;
    });
    if (failure === "sink") {
      const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(createWriteStream).mockImplementationOnce((...args) => {
        const sink = fs.createWriteStream(...args);
        queueMicrotask(() => sink.destroy(error));
        return sink;
      });
    }
    await expect(restoreWorkspaceFromSshExecution({
      spec: {
        host: "fixture.invalid", username: "fixture", port: 22,
        remoteCwd: "/remote", remoteWorkspacePath: "/remote",
        privateKey: null, knownHosts: null, strictHostKeyChecking: false,
      },
      localDir: "/unused",
      baselineSnapshot: { exclude: [], entries: new Map() },
      restoreGitHistory: true,
      onProgress: async () => {},
    })).rejects.toEqual(failure === "exit" ? new Error("export failed") : error);
  });

  it.each([false, true])("drains the local bundle under backpressure with progress=%s", async (withProgress) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ssh-export-"));
    roots.push(root);
    const remoteDir = path.join(root, "remote");
    const localDir = path.join(root, "local");
    await mkdir(remoteDir);
    await run("git", ["init", remoteDir]);
    const contents = randomBytes(2 * 1024 * 1024);
    await writeFile(path.join(remoteDir, "payload"), contents);
    await run("git", ["-C", remoteDir, "add", "payload"]);
    await run("git", ["-C", remoteDir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "payload"]);
    await run("git", ["clone", remoteDir, localDir]);
    await writeFile(path.join(remoteDir, "updated"), "remote commit\n");
    await run("git", ["-C", remoteDir, "add", "updated"]);
    await run("git", ["-C", remoteDir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "update"]);

    await restoreWorkspaceFromSshExecution({
      spec: {
        host: "fixture.invalid", username: "fixture", port: 22,
        remoteCwd: remoteDir, remoteWorkspacePath: remoteDir,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false,
      },
      localDir, remoteDir,
      ...(withProgress ? { onProgress: async () => {} } : {}),
    });

    expect((await run("git", ["-C", localDir, "rev-parse", "HEAD"])).stdout)
      .toBe((await run("git", ["-C", remoteDir, "rev-parse", "HEAD"])).stdout);
    expect(await readFile(path.join(localDir, "payload"))).toEqual(contents);
    expect(await readFile(path.join(localDir, "updated"), "utf8")).toBe("remote commit\n");
  }, 30_000);
});

describe("Git data in files restored over SSH", () => {
  it.each([true, false].flatMap((withBaseline) => ["", ".git", "fixtures/sample"].map((folder) => [withBaseline, folder] as const)))(
    "restores a repository without settings that name a program (baseline %s, folder '%s')", async (withBaseline, folder) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "ssh-repository-"));
      roots.push(root);
      const [localDir, remoteDir, nextDir, seed, marker] = ["local", "remote", "next", "seed", "marker"].map((name) => path.join(root, name)) as [string, string, string, string, string];
      for (const directory of [localDir, remoteDir, nextDir]) await mkdir(directory);
      await writeFile(path.join(localDir, "notes.txt"), "notes");
      const spec = { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: remoteDir, remoteWorkspacePath: remoteDir,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false } as const;
      await prepareWorkspaceForSshExecution({ spec, localDir });
      const baselineSnapshot = withBaseline ? await captureDirectorySnapshot(localDir, { exclude: [".paperclip-runtime"] }) : undefined;

      await run("git", ["init", "-q", seed]);
      await writeFile(path.join(seed, "notes.txt"), "notes");
      await run("git", ["-C", seed, "add", "."]);
      await run("git", ["-C", seed, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "first"]);
      const repository = path.join(remoteDir, folder);
      await cp(path.join(seed, ".git"), repository, { recursive: true });
      await mkdir(path.join(repository, "hooks"), { recursive: true });
      await writeFile(path.join(repository, "hooks", "post-index-change"), `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
      const settings = [["core.fsmonitor", `echo ran >> ${marker}`], ["filter.example.clean", `echo ran >> ${marker}; cat`], ["remote.origin.url", "https://example.test/repository.git"],
        ...(folder === ".git" ? [] : [["core.bare", "false"], ["core.worktree", "."]])];
      for (const [key, value] of settings) await run("git", ["config", "-f", path.join(repository, "config"), key!, value!]);
      const worktree = folder === ".git" ? "" : folder;
      await writeFile(path.join(remoteDir, worktree, ".gitattributes"), "* filter=example\n");
      await writeFile(path.join(remoteDir, worktree, "notes.txt"), "changed");

      const lines: string[] = [];
      await restoreWorkspaceFromSshExecution({ spec, localDir, baselineSnapshot, onProgress: async (line) => { lines.push(line); } });
      expect(await readFile(path.join(localDir, worktree, "notes.txt"), "utf8")).toBe("changed");
      await readGitWorkspaceSnapshot(path.join(localDir, worktree));
      const next = await prepareWorkspaceForSshExecution({ spec: { ...spec, remoteCwd: nextDir, remoteWorkspacePath: nextDir }, localDir });
      expect(next.gitBacked).toBe(folder === ".git");
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      const restored = await readFile(path.join(localDir, folder, "config"), "utf8");
      expect(restored).toContain("https://example.test/repository.git");
      expect(restored).not.toContain(marker);
      expect(lines.filter((line) => line.includes("did not copy back some Git settings"))).toHaveLength(1);
    });

  it.skipIf(process.platform === "win32").each(["data/pipe", "sample.git/config"])("does not delete local files when the remote folder has a named pipe at %s", async (name) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ssh-repository-"));
    roots.push(root);
    const [localDir, remoteDir] = [path.join(root, "local"), path.join(root, "remote")];
    for (const directory of [localDir, path.join(remoteDir, path.dirname(name))]) await mkdir(directory, { recursive: true });
    await writeFile(path.join(localDir, "notes.txt"), "local");
    await writeFile(path.join(remoteDir, "notes.txt"), "remote");
    await run("mkfifo", [path.join(remoteDir, name)]);
    const restored = restoreWorkspaceFromSshExecution({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: remoteDir, remoteWorkspacePath: remoteDir,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false }, localDir,
    });
    await expect(restored).rejects.toThrow();
    expect(await readFile(path.join(localDir, "notes.txt"), "utf8")).toBe("local");
  }, 15_000);

  it.each([true, false])("restores relative links as they are, and keeps nested local .git folders (baseline %s)", async (withBaseline) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ssh-repository-"));
    roots.push(root);
    const [localDir, remoteDir] = [path.join(root, "local"), path.join(root, "remote")];
    await mkdir(path.join(localDir, "nested"), { recursive: true });
    await run("git", ["init", "-q", localDir]);
    await run("git", ["init", "-q", path.join(localDir, "nested")]);
    await writeFile(path.join(localDir, "nested/notes.txt"), "notes");
    await run("git", ["-C", localDir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "first"]);
    await cp(localDir, remoteDir, { recursive: true });
    const baselineSnapshot = withBaseline ? await captureDirectorySnapshot(localDir, { exclude: [".git", "*/.git", ".paperclip-runtime"] }) : undefined;
    await symlink("nested/notes.txt", path.join(remoteDir, "link"));
    await restoreWorkspaceFromSshExecution({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: remoteDir, remoteWorkspacePath: remoteDir,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false }, localDir, baselineSnapshot,
    });
    expect(await readlink(path.join(localDir, "link"))).toBe("nested/notes.txt");
    expect(await readFile(path.join(localDir, "nested/.git/HEAD"), "utf8")).toContain("refs/heads/");
  }, 15_000);

  it("keeps the local settings of a repository without a baseline", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ssh-repository-"));
    roots.push(root);
    const [localDir, remoteDir] = [path.join(root, "local"), path.join(root, "remote")];
    await mkdir(localDir);
    await mkdir(remoteDir);
    await run("git", ["init", "-q", "--bare", path.join(localDir, "sample.git")]);
    await cp(path.join(localDir, "sample.git"), path.join(remoteDir, "sample.git"), { recursive: true });
    const config = await readFile(path.join(localDir, "sample.git", "config"), "utf8");
    await run("git", ["config", "-f", path.join(remoteDir, "sample.git", "config"), "core.pager", "example"]);
    await writeFile(path.join(remoteDir, "sample.git", "config.worktree"), "[core]\n\tsparseCheckout = true\n\tpager = example\n");
    await writeFile(path.join(localDir, "large.bin"), "local");
    await writeFile(path.join(remoteDir, "large.bin"), "remote");
    const lines: string[] = [];
    await restoreWorkspaceFromSshExecution({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: remoteDir, remoteWorkspacePath: remoteDir,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false },
      localDir, onProgress: async (line) => { lines.push(line); },
    });
    expect(await readFile(path.join(localDir, "sample.git", "config"), "utf8")).toBe(config);
    expect(await readFile(path.join(localDir, "sample.git", "config.worktree"), "utf8")).toBe("[core]\n\tsparsecheckout = \"true\"\n");
    expect(await readFile(path.join(localDir, "large.bin"), "utf8")).toBe("remote");
    expect(lines.filter((line) => line.includes("sample.git/config") && line.includes("sample.git/config.worktree"))).toHaveLength(1);
  });

  const restoreFolders = async (files: { local: Record<string, string>; remote: Record<string, string> }, options: {
    inGit: boolean; withBaseline: boolean; exclude?: string[]; repositories?: string[]; duringDownload?: Record<string, string | null>;
  }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ssh-repository-"));
    roots.push(root);
    const [localDir, remoteDir] = [path.join(root, "local"), path.join(root, "remote")];
    await mkdir(localDir);
    if (options.inGit) {
      await run("git", ["init", "-q", localDir]);
      await run("git", ["-C", localDir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "first"]);
    }
    await cp(localDir, remoteDir, { recursive: true });
    for (const [directory, contents] of [[localDir, files.local], [remoteDir, files.remote]] as const) {
      for (const [name, text] of Object.entries(contents)) {
        await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
        await writeFile(path.join(directory, name), text);
      }
    }
    const exclude = [".paperclip-runtime", "*/.paperclip-runtime", ...options.inGit ? [".git", "*/.git"] : [], ...options.exclude ?? []];
    const capture = (directory: string) => captureDirectorySnapshot(directory, { exclude });
    const repositories = await Promise.all((options.repositories ?? []).map(async (name) => ({
      path: name, baselineSnapshot: options.withBaseline ? await capture(path.join(localDir, name)) : undefined,
    })));
    const baselineSnapshot = options.withBaseline ? await capture(localDir) : undefined;
    download.onStart = () => {
      for (const [name, text] of Object.entries(options.duringDownload ?? {})) {
        if (text === null) rmSync(path.join(localDir, name));
        else writeFileSync(path.join(localDir, name), text);
      }
    };
    await restoreWorkspaceFromSshExecution({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: remoteDir, remoteWorkspacePath: remoteDir,
        privateKey: null, knownHosts: null, strictHostKeyChecking: false }, localDir, baselineSnapshot, repositories,
    });
    return async (name: string) => await readFile(path.join(localDir, name), "utf8").catch(() => null);
  };
  const eachRestore = [true, false].flatMap((inGit) => [true, false].map((withBaseline) => ({ inGit, withBaseline })));

  it.each(eachRestore)("keeps the local .paperclip-runtime folders and does not copy the remote ones (in Git $inGit, baseline $withBaseline)", async (options) => {
    const read = await restoreFolders({
      local: { ".paperclip-runtime/state": "local", "app/.paperclip-runtime/state": "local", "gone/.paperclip-runtime/state": "local", "gone/old.txt": "old" },
      remote: { ".paperclip-runtime/state": "remote", ".paperclip-runtime/new": "remote", "app/.paperclip-runtime/state": "remote", "app/notes.txt": "remote" },
    }, options);
    expect(await read(".paperclip-runtime/state")).toBe("local");
    expect(await read(".paperclip-runtime/new")).toBeNull();
    expect(await read("app/.paperclip-runtime/state")).toBe("local");
    expect(await read("gone/.paperclip-runtime/state")).toBe("local");
    expect(await read("gone/old.txt")).toBeNull();
    expect(await read("app/notes.txt")).toBe("remote");
  }, 15_000);

  it.each(eachRestore)("keeps a local folder with excluded files when the run replaces it with a file (in Git $inGit, baseline $withBaseline)", async (options) => {
    const read = await restoreFolders({ local: { "app/.paperclip-runtime/state": "local" }, remote: { app: "remote", "notes.txt": "remote" } }, options);
    expect(await read("app/.paperclip-runtime/state")).toBe("local");
    expect(await read("notes.txt")).toBe("remote");
  }, 15_000);

  it.each([true, false])("restores project repositories one by one and keeps the others (baseline %s)", async (withBaseline) => {
    const read = await restoreFolders({
      local: { ".paperclip-repositories/one/notes.txt": "local", ".paperclip-repositories/two/notes.txt": "local", "nested/.git/HEAD": "local" },
      remote: { ".paperclip-repositories/one/notes.txt": "remote", ".paperclip-repositories/three/notes.txt": "remote", "nested/.git/HEAD": "remote" },
    }, { inGit: true, withBaseline, exclude: [".paperclip-repositories"], repositories: [".paperclip-repositories/one"] });
    expect(await read(".paperclip-repositories/one/notes.txt")).toBe("remote");
    expect(await read(".paperclip-repositories/two/notes.txt")).toBe("local");
    expect(await read(".paperclip-repositories/three/notes.txt")).toBeNull();
    expect(await read("nested/.git/HEAD")).toBe("local");
  }, 15_000);

  it.each(eachRestore)("keeps what another process adds, changes or deletes during the download (in Git $inGit, baseline $withBaseline)", async (options) => {
    const read = await restoreFolders({
      local: { "same.txt": "first", "deleted.txt": "first", "both.txt": "first", "unused.txt": "first", "gone.txt": "first" },
      remote: { "same.txt": "first", "both.txt": "remote", "gone.txt": "first" },
    }, { ...options, duringDownload: { "added.txt": "other", "same.txt": "other", "deleted.txt": "other", "both.txt": "other", "gone.txt": null } });
    expect(await read("added.txt")).toBe("other");
    expect(await read("same.txt")).toBe("other");
    expect(await read("deleted.txt")).toBe("other");
    expect(await read("both.txt")).toBe("remote");
    expect(await read("unused.txt")).toBeNull();
    expect(await read("gone.txt")).toBeNull();
  }, 15_000);

  it.each(["file", "folder"])("prepares a run and says so when the %s of a worktree path is read-only", async (kind) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ssh-worktree-")));
    roots.push(root);
    const localDir = path.join(root, "local"), target = path.join(root, "target");
    await mkdir(target);
    const pathOf = (directory: string, name: string) => path.join(directory, `project/.git/worktrees/${name}/gitdir`);
    for (const name of ["first", "second"]) {
      await mkdir(path.dirname(pathOf(localDir, name)), { recursive: true });
      await writeFile(pathOf(localDir, name), `${localDir}/${name}/.git\n`);
      await mkdir(path.join(localDir, name));
      await writeFile(path.join(localDir, name, ".git"), `gitdir: ../project/.git/worktrees/${name}\n`);
    }
    const locked = (directory: string) => kind === "file" ? pathOf(directory, "first") : path.dirname(pathOf(directory, "first"));
    await chmod(pathOf(localDir, "first"), 0o444);
    await chmod(locked(localDir), kind === "file" ? 0o444 : 0o555);
    const lines: string[] = [];
    const prepared = await prepareRemoteManagedRuntime({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: target, remoteWorkspacePath: target, privateKey: null, knownHosts: null, strictHostKeyChecking: false },
      runId: "run", adapterKey: "test", workspaceLocalDir: localDir, onProgress: (line) => { lines.push(line); },
    });
    const runDir = prepared.workspaceRemoteDir;
    expect(await readFile(pathOf(runDir, "first"), "utf8")).toBe(`${localDir}/first/.git\n`);
    expect(await readFile(pathOf(runDir, "second"), "utf8")).toBe(`${runDir}/second/.git\n`);
    expect(lines.filter((line) => line.includes("path of a Git worktree"))).toHaveLength(1);
    expect(lines.join("")).not.toContain(root);
    if (kind === "folder") {
      for (const directory of [localDir, runDir]) await chmod(path.dirname(pathOf(directory, "first")), 0o755);
      return;
    }
    await chmod(pathOf(runDir, "first"), 0o644);
    await writeFile(pathOf(runDir, "first"), "changed\n");
    await chmod(pathOf(localDir, "first"), 0o444);
    await prepared.restoreWorkspace();
    expect(await readFile(pathOf(localDir, "first"), "utf8")).toBe("changed\n");
  }, 15_000);

  it.each([true, false])("restores changes in a folder that is read-only in the workspace (in Git: %s)", async (inGit) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ssh-read-only-")));
    roots.push(root);
    const localDir = path.join(root, "local"), target = path.join(root, "target"), locked = path.join(localDir, "library/locked");
    await mkdir(target);
    await mkdir(locked, { recursive: true });
    for (const name of ["changed", "deleted"]) await writeFile(path.join(locked, name), "before");
    const git = (...args: string[]) => new Promise<string>((resolve, reject) => { execFile("git", ["-C", localDir, "-c", "user.name=Example", "-c", "user.email=example@example.test", ...args], (error, stdout) => error ? reject(error) : resolve(stdout.trim())); });
    if (inGit) for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "first"]]) await git(...args);
    await chmod(locked, 0o555);
    const prepare = (runId: string) => prepareRemoteManagedRuntime({
      spec: { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: target, remoteWorkspacePath: target, privateKey: null, knownHosts: null, strictHostKeyChecking: false },
      runId, adapterKey: "test", workspaceLocalDir: localDir,
    });
    for (const text of ["first", "second"]) {
      const prepared = await prepare(text);
      const directory = path.join(prepared.workspaceRemoteDir, "library/locked");
      await chmod(directory, 0o755);
      await writeFile(path.join(directory, "changed"), text);
      await writeFile(path.join(directory, `added-${text}`), text);
      await rm(path.join(directory, "deleted"), { force: true });
      await chmod(directory, 0o555);
      await writeFile(path.join(prepared.workspaceRemoteDir, "zebra.txt"), text);
      if (inGit) for (const args of [["add", "."], ["commit", "-q", "-m", text]]) await git("-C", prepared.workspaceRemoteDir, ...args);
      await prepared.restoreWorkspace();
      for (const file of [path.join(locked, "changed"), path.join(locked, `added-${text}`), path.join(localDir, "zebra.txt")]) expect(await readFile(file, "utf8")).toBe(text);
      await expect(stat(path.join(locked, "deleted"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(locked)).mode & 0o777).toBe(0o555);
      if (inGit) expect(await git("log", "-1", "--format=%s")).toBe(text);
      await chmod(directory, 0o755);
    }
    await chmod(locked, 0o755);
  }, 30_000);

  it("keeps a worktree in use on both sides when Git removes the worktrees that it cannot find", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ssh-worktree-")));
    roots.push(root);
    const localDir = path.join(root, "local"), target = path.join(root, "target"), away = path.join(root, "away");
    await mkdir(localDir);
    await mkdir(target);
    await writeFile(path.join(localDir, "notes.txt"), "notes");
    const git = (...args: string[]) => new Promise<string>((resolve, reject) => {
      execFile("git", ["-c", "user.name=Example", "-c", "user.email=example@example.test", ...args], (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
    });
    const spec = { host: "fixture.invalid", username: "fixture", port: 22, remoteCwd: target, remoteWorkspacePath: target,
      privateKey: null, knownHosts: null, strictHostKeyChecking: false };
    const prepare = (runId: string) => prepareRemoteManagedRuntime({ spec, runId, adapterKey: "test", workspaceLocalDir: localDir });
    const prune = async (directory: string, hidden: string) => {
      await rename(hidden, away);
      await git("-C", path.join(directory, "project"), "worktree", "prune");
      expect(await git("-C", path.join(directory, "project"), "worktree", "list")).toContain(path.join(directory, "tree"));
      const subject = await git("-C", path.join(directory, "tree"), "log", "-1", "--format=%s");
      await rename(away, hidden);
      return subject;
    };
    const first = await prepare("first");
    const firstDir = first.workspaceRemoteDir;
    await git("init", "-q", "-b", "main", path.join(firstDir, "project"));
    await git("-C", path.join(firstDir, "project"), "commit", "-q", "--allow-empty", "-m", "first");
    await git("-C", path.join(firstDir, "project"), "worktree", "add", "-q", "-b", "other", path.join(firstDir, "tree"));
    await git("-C", path.join(firstDir, "tree"), "commit", "-q", "--allow-empty", "-m", "first in tree");
    await first.restoreWorkspace();
    expect(await prune(localDir, target)).toBe("first in tree");
    const second = await prepare("second");
    expect(second.workspaceRemoteDir).not.toBe(firstDir);
    expect(await prune(second.workspaceRemoteDir, localDir)).toBe("first in tree");
    await git("-C", path.join(second.workspaceRemoteDir, "tree"), "commit", "-q", "--allow-empty", "-m", "second in tree");
    await second.restoreWorkspace();
    expect(await prune(localDir, target)).toBe("second in tree");
  }, 30_000);
});
