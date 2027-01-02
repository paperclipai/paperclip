import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { materializeFreshWorkspaceSeed } from "./fresh-workspace-seed.js";

const execFile = promisify(execFileCallback);
const git = async (cwd: string, ...args: string[]) =>
  (await execFile("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args])).stdout.trim();

describe("materializeFreshWorkspaceSeed", () => {
  let scratch: string | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (scratch) await rm(scratch, { recursive: true, force: true });
    scratch = null;
  });

  it("seeds from a base ref commit that only a remote-tracking branch contains", async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "fresh-seed-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(scratch, "home"));
    const remote = path.join(scratch, "remote.git");
    const upstream = path.join(scratch, "upstream");
    const project = path.join(scratch, "project");
    await execFile("git", ["init", "--bare", "--initial-branch=main", remote]);
    await execFile("git", ["clone", remote, upstream]);
    await writeFile(path.join(upstream, "file.txt"), "one\n");
    await git(upstream, "add", "file.txt");
    await git(upstream, "commit", "-m", "one");
    await git(upstream, "push", "origin", "HEAD:main");
    await execFile("git", ["clone", remote, project]);
    await writeFile(path.join(upstream, "file.txt"), "two\n");
    await git(upstream, "commit", "-am", "two");
    await git(upstream, "push", "origin", "HEAD:main");
    await git(project, "fetch", "origin");
    const remoteCommit = await git(project, "rev-parse", "origin/main");
    expect(await git(project, "rev-parse", "main")).not.toBe(remoteCommit);

    const destination = await materializeFreshWorkspaceSeed({
      companyId: "company-1", issueId: "issue-1", runId: "run-1", sourceCwd: project, baseRef: "origin/main",
    });

    expect(await git(destination, "rev-parse", "HEAD")).toBe(remoteCommit);
    expect(await readFile(path.join(destination, "file.txt"), "utf8")).toBe("two\n");
  });

  it("seeds the same folder when the source is a subdirectory of a repository", async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "fresh-seed-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(scratch, "home"));
    const repo = path.join(scratch, "repo");
    const subdirectory = path.join(repo, "org", "output");
    await execFile("git", ["init", "--initial-branch=main", repo]);
    await mkdir(subdirectory, { recursive: true });
    await writeFile(path.join(subdirectory, "file.txt"), "one\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "one");
    const input = { companyId: "company-1", issueId: "issue-1", runId: "run-1", sourceCwd: subdirectory };

    const destination = await materializeFreshWorkspaceSeed(input);

    expect(destination.endsWith(path.join("workspace", "org", "output"))).toBe(true);
    expect(await readFile(path.join(destination, "file.txt"), "utf8")).toBe("one\n");
    expect(await materializeFreshWorkspaceSeed(input)).toBe(destination);
  });

  it("creates an empty folder for a subdirectory that has no committed files", async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "fresh-seed-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(scratch, "home"));
    const repo = path.join(scratch, "repo");
    const subdirectory = path.join(repo, "output");
    await execFile("git", ["init", "--initial-branch=main", repo]);
    await git(repo, "commit", "--allow-empty", "-m", "one");
    await mkdir(subdirectory);

    const destination = await materializeFreshWorkspaceSeed({
      companyId: "company-1", issueId: "issue-1", runId: "run-1", sourceCwd: subdirectory,
    });

    expect(await readdir(destination)).toEqual([]);
  });

  it("rejects a committed symlink in the seeded subdirectory path without touching its target", async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "fresh-seed-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(scratch, "home"));
    const outside = path.join(scratch, "outside");
    const repo = path.join(scratch, "repo");
    const subdirectory = path.join(repo, "org", "output");
    await mkdir(outside);
    await execFile("git", ["init", "--initial-branch=main", repo]);
    await symlink(outside, path.join(repo, "org"));
    await git(repo, "add", "org");
    await git(repo, "commit", "-m", "symlink");
    const symlinkCommit = await git(repo, "rev-parse", "HEAD");
    await rm(path.join(repo, "org"));
    await mkdir(subdirectory, { recursive: true });

    await expect(materializeFreshWorkspaceSeed({
      companyId: "company-1", issueId: "issue-1", runId: "run-1", sourceCwd: subdirectory, baseRef: symlinkCommit,
    })).rejects.toThrow("Fresh workspace subdirectory is not a directory");
    expect(await readdir(outside)).toEqual([]);
  });
});
