import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdtemp, mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { githubBrokerEnvironment, githubLauncherSource } from "./github-launcher.js";
const exec = promisify(execFile);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("managed GitHub launchers", () => {

  it("uses a private interpreter without selecting Node from PATH", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-interpreter-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const managed = path.join(root, "managed"), real = path.join(root, "real");
    await mkdir(managed); await mkdir(real);
    const source = githubLauncherSource({ interpreterPath: process.execPath });
    const defaultSource = githubLauncherSource();
    expect(defaultSource.split("\n")[0]).toBe("#!/usr/bin/env node");
    expect(source.split("\n")[0]).toBe(`#!${process.execPath}`);
    expect(source.slice(source.indexOf("\n"))).toBe(defaultSource.slice(defaultSource.indexOf("\n")));
    const launcher = path.join(managed, "git");
    await writeFile(launcher, source, { mode: 0o700 });
    await writeFile(path.join(real, "node"), "#!/bin/sh\nexit 126\n", { mode: 0o700 });
    await writeFile(path.join(real, "git"), "#!/bin/sh\nprintf 'private interpreter works'\n", { mode: 0o700 });
    const env = { ...githubBrokerEnvironment({}, { url: "", token: "" }), HOME: root,
      GH_CONFIG_DIR: path.join(root, "config"), PATH: `${managed}${path.delimiter}${real}` };
    expect((await exec(launcher, ["--version"], { env })).stdout).toBe("private interpreter works");
  });

  it.each(["", "relative/node", "/runtime/node --flag", "/runtime/node\nexit 1", "/runtime/node\0"])(
    "rejects an invalid interpreter path %j", interpreterPath => {
      expect(() => githubLauncherSource({ interpreterPath })).toThrow("absolute path without whitespace");
    },
  );
  it.each([false, true])("rejects a PATH shim that re-enters the same helper before it can recurse (broker file: %s)", async brokerFile => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-recursion-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const managed = path.join(root, "managed"), shim = path.join(root, "shim"), calls = path.join(root, "calls");
    await mkdir(managed); await mkdir(shim);
    const launcher = path.join(managed, "git");
    await writeFile(launcher, githubLauncherSource({ brokerFile }), { mode: 0o700 });
    // Bound the pre-fix reproduction: the fixture stops at three invocations.
    await writeFile(path.join(shim, "git"), `#!${process.execPath}
const fs = require("node:fs"), {spawnSync} = require("node:child_process");
fs.appendFileSync(${JSON.stringify(calls)}, "call\\n");
if (fs.readFileSync(${JSON.stringify(calls)}, "utf8").trim().split("\\n").length >= 3) process.exit(99);
const result = spawnSync(${JSON.stringify(launcher)}, process.argv.slice(2), {env: process.env, stdio: "inherit"});
process.exit(result.status ?? 98);
`, { mode: 0o700 });
    const env = { ...process.env, ...githubBrokerEnvironment({}, {url: "", token: ""}),
      PATH: `${managed}${path.delimiter}${shim}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin` };
    await expect(exec(launcher, ["--version"], {env, timeout: 5000})).rejects.toMatchObject({
      code: 126, stderr: expect.stringContaining("launcher_recursion_rejected"),
    });
    expect((await readFile(calls, "utf8")).trim().split("\n")).toEqual(["call"]);
  });

  it("snapshots a staged tree and reports unstaged files without capturing GitHub credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-snapshot-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed"), repo = path.join(root, "repo");
    await mkdir(bin); await mkdir(repo);
    await exec("git", ["init", "-q", repo]);
    await writeFile(path.join(repo, "tracked.txt"), "staged contents\n");
    await exec("git", ["-C", repo, "add", "tracked.txt"]);
    const expectedTree = (await exec("git", ["-C", repo, "write-tree"])).stdout;
    await writeFile(path.join(repo, "tracked.txt"), "unstaged contents\n");
    await writeFile(path.join(bin, "git"), githubLauncherSource(), { mode: 0o700 });
    let captures = 0;
    const server = createServer((_req, res) => {
      captures++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "unavailable", reason: "No GitHub connection" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const env = { ...process.env, ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "run-capability" }), PATH: `${bin}:${process.env.PATH}` };
    const git = (...args: string[]) => exec(path.join(bin, "git"), args, { cwd: root, env });
    const tree = await git("--git-dir", path.join(repo, ".git"), "--work-tree", repo, "write-tree");
    const diff = await git("-C", repo, "-c", "core.quotepath=false", "diff-files", "--name-only", "-z", "--", ".");
    expect(tree.stdout).toBe(expectedTree);
    expect(diff.stdout).toBe("tracked.txt\0");
    expect(captures).toBe(0);
  });

  it.each(["missing", "absent", "unavailable", "rejected"])("commits local work without an identity when GitHub access is %s", async (access) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-default-author-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed");
    await mkdir(bin);
    await exec("git", ["init", root]);
    await writeFile(path.join(bin, "git"), githubLauncherSource(), { mode: 0o700 });
    const server = createServer((_req, res) => {
      res.writeHead(access === "rejected" ? 403 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: access, env: {
        GH_TOKEN: "rejected-token", GIT_AUTHOR_NAME: "Rejected", GIT_AUTHOR_EMAIL: "rejected@example.test",
        GIT_COMMITTER_NAME: "Rejected", GIT_COMMITTER_EMAIL: "rejected@example.test",
      } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const env = { ...process.env, ...githubBrokerEnvironment({
      GH_TOKEN: "host-token", GIT_AUTHOR_NAME: "Host", GIT_AUTHOR_EMAIL: "host@example.test",
      GIT_COMMITTER_NAME: "Host", GIT_COMMITTER_EMAIL: "host@example.test",
    }, { url: `http://127.0.0.1:${port}`, token: access === "missing" ? "" : "run-capability" }),
      PATH: `${bin}:${process.env.PATH}` };
    await writeFile(path.join(root, "work.txt"), "saved work\n");
    await exec(path.join(bin, "git"), ["add", "work.txt"], { cwd: root, env });
    await exec(path.join(bin, "git"), ["commit", "-m", "Save local work"], { cwd: root, env });
    expect((await exec("git", ["-C", root, "log", "-1", "--format=%an <%ae>|%cn <%ce>"])).stdout.trim())
      .toBe("Paperclip <noreply@paperclip.ing>|Paperclip <noreply@paperclip.ing>");
    expect((await exec("git", ["-C", root, "show", "HEAD:work.txt"])).stdout).toBe("saved work\n");
    await expect(exec("git", ["-C", root, "config", "--local", "--get", "user.name"])).rejects.toThrow();
    await expect(exec("git", ["-C", root, "config", "--local", "--get", "user.email"])).rejects.toThrow();
  });

  it("disables interactive GitHub CLI prompts in both broker environment and staged launcher", async () => {
    const brokerEnv = githubBrokerEnvironment({}, { url: "http://127.0.0.1:1", token: "run-capability" });
    expect(brokerEnv.GH_PROMPT_DISABLED).toBe("1");
    expect(brokerEnv.GIT_TERMINAL_PROMPT).toBe("0");

    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-prompt-disabled-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const managed = path.join(root, "managed");
    const real = path.join(root, "real");
    await mkdir(managed);
    await mkdir(real);
    await writeFile(path.join(managed, "gh"), githubLauncherSource(), { mode: 0o700 });
    await writeFile(
      path.join(real, "gh"),
      "#!/bin/sh\nprintf 'GH_PROMPT_DISABLED=%s GIT_TERMINAL_PROMPT=%s\\n' \"$GH_PROMPT_DISABLED\" \"$GIT_TERMINAL_PROMPT\"\n",
      { mode: 0o700 },
    );
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "unavailable", reason: "No GitHub connection" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const env = {
      ...process.env,
      ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "run-capability" }),
      GH_PROMPT_DISABLED: "",
      PATH: `${managed}:${real}:${process.env.PATH}`,
    };
    const result = await exec(path.join(managed, "gh"), ["pr", "status"], { cwd: root, env });
    expect(result.stdout.trim()).toBe("GH_PROMPT_DISABLED=1 GIT_TERMINAL_PROMPT=0");
  });
  it.each(["repository", "command"])("uses explicit %s identity for local commits without managed credentials", async (identitySource) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-local-identity-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed");
    await mkdir(bin);
    await exec("git", ["init", root]);
    await writeFile(path.join(bin, "git"), githubLauncherSource(), { mode: 0o700 });
    const env = { ...process.env, ...githubBrokerEnvironment({
      GH_TOKEN: "host-token", GIT_AUTHOR_NAME: "Host", GIT_COMMITTER_NAME: "Host",
    }, { url: "", token: "" }), PATH: `${bin}:${process.env.PATH}` };
    const git = async (...args: string[]) => (await exec(path.join(bin, "git"), args, { cwd: root, env })).stdout.trim();
    expect(await git("var", "GIT_AUTHOR_IDENT")).toMatch(/^Paperclip <noreply@paperclip.ing>/);
    expect(await git("var", "GIT_COMMITTER_IDENT")).toMatch(/^Paperclip <noreply@paperclip.ing>/);
    if (identitySource === "repository") {
      await git("config", "user.name", "Local Author");
      await git("config", "user.email", "local@example.test");
    }
    await git(...(identitySource === "command" ? ["-c", "user.name=Local Author", "-c", "user.email=local@example.test"] : []),
      "commit", "--allow-empty", "-m", "Local work");
    expect(await git("log", "-1", "--format=%an <%ae>|%cn <%ce>"))
      .toBe("Local Author <local@example.test>|Local Author <local@example.test>");
  });

  it.each(["broker-offline", "config-unwritable", "capability-rejected"])("keeps real local Git usable when %s", async (failure) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-failure-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed");
    await mkdir(bin);
    await exec("git", ["init", root]);
    await exec("git", ["-C", root, "config", "user.name", "Local Author"]);
    await exec("git", ["-C", root, "config", "user.email", "local@example.test"]);
    await writeFile(path.join(bin, "git"), githubLauncherSource(), { mode: 0o700 });
    const server = createServer((_req, res) => { res.writeHead(403); res.end(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    if (failure === "broker-offline") await new Promise<void>(resolve => server.close(() => resolve()));
    else cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const configRoot = path.join(root, "config");
    if (failure === "config-unwritable") await writeFile(configRoot, "not a directory");
    const result = await exec(path.join(bin, "git"), ["remote"], { cwd: root, env: {
      ...process.env, ...githubBrokerEnvironment({ GH_TOKEN: "host-must-not-leak" }, { url: `http://127.0.0.1:${port}`, token: "private-capability" }),
      GH_CONFIG_DIR: configRoot, PATH: `${bin}:${process.env.PATH}`,
    } });
    expect(result.stderr).toContain(failure === "broker-offline" ? "broker_transport_unavailable" : failure === "config-unwritable" ? "configuration_directory_unavailable" : "capability_rejected");
    expect(result.stderr).not.toMatch(/host-must-not-leak|private-capability/);
    await exec(path.join(bin, "git"), ["commit", "--allow-empty", "-m", "Offline work"], { cwd: root, env: {
      ...process.env, ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "private-capability" }),
      GH_CONFIG_DIR: configRoot, PATH: `${bin}:${process.env.PATH}`,
    } });
  }, 15_000); // broker-offline retries the transport twice per command before it falls back

  it("explains unavailable access while allowing local work without credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-diagnostic-"));
    cleanups.push(() => rm(root, {recursive:true,force:true}));
    const bin = path.join(root,"managed"), realBin = path.join(root,"real");
    await mkdir(bin); await mkdir(realBin);
    await writeFile(path.join(bin,"gh"), githubLauncherSource(), {mode:0o700});
    await writeFile(path.join(realBin,"gh"), '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({token:process.env.GH_TOKEN ?? null}));', {mode:0o700});
    const server = createServer((_req,res) => {
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({status:"unavailable",reason:"More than one managed GitHub identity matches this run",env:{GH_TOKEN:"must-not-be-used"}}));
    });
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    cleanups.push(() => new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve())));
    const {port} = server.address() as {port:number};
    const result = await exec(path.join(bin,"gh"), [], {env:{...process.env,...githubBrokerEnvironment({GH_TOKEN:"host-token"},{url:`http://127.0.0.1:${port}`,token:"run-capability"}),PATH:`${bin}:${realBin}:${process.env.PATH}`}});
    expect(JSON.parse(result.stdout)).toEqual({token:null});
    expect(result.stderr).toContain("More than one managed GitHub identity matches this run");
    expect(result.stderr).not.toMatch(/host-token|must-not-be-used|run-capability/);
  });
  it("sends repository creation and forks to the connection's tools when a connection is in use", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-repository-tools-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed"), realBin = path.join(root, "real");
    await mkdir(bin); await mkdir(realBin);
    await writeFile(path.join(bin, "gh"), githubLauncherSource(), { mode: 0o700 });
    await writeFile(path.join(realBin, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({args:process.argv.slice(2),token:process.env.GH_TOKEN ?? null}));', { mode: 0o700 });
    let status = "available";
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status, env: { GH_TOKEN: "managed-token" } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const env = { ...process.env, ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "run-capability" }),
      PATH: `${bin}:${realBin}:${process.env.PATH}` };
    const gh = (...args: string[]) => exec(path.join(bin, "gh"), args, { env });
    for (const [args, tool] of [
      [["repo", "create", "demo", "--private"], "create_repository"],
      [["repo", "new", "demo"], "create_repository"],
      [["repo", "fork", "octo-org/tools", "--org", "acme"], "fork_repository"],
    ] as const) {
      const failure = await gh(...args).catch((error: { code?: number; stdout?: string; stderr?: string }) => error);
      expect(failure).toMatchObject({ code: 1, stdout: "" });
      expect(failure.stderr).toContain(`GitHub connection's ${tool} tool`);
      expect(failure.stderr).not.toContain("managed-token");
    }
    expect(JSON.parse((await gh("repo", "create", "--help")).stdout))
      .toEqual({ args: ["repo", "create", "--help"], token: "managed-token" });
    expect(JSON.parse((await gh("repo", "view", "octo-org/tools")).stdout))
      .toEqual({ args: ["repo", "view", "octo-org/tools"], token: "managed-token" });
    // Without a connection there are no connection tools; gh runs unchanged.
    status = "absent";
    expect(JSON.parse((await gh("repo", "create", "demo")).stdout)).toEqual({ args: ["repo", "create", "demo"], token: null });
  });
  it.each(["before-write", "partial-write"])("keeps Git and managed credentials available after a %s failure", async (failure) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-default-write-failure-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed"), realBin = path.join(root, "real");
    await mkdir(bin); await mkdir(realBin);
    await exec("git", ["init", root]);
    for (const name of ["git", "gh"]) await writeFile(path.join(bin, name), githubLauncherSource(), { mode: 0o700 });
    await writeFile(path.join(realBin, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");', { mode: 0o700 });
    const fault = path.join(root, "write-fault.cjs");
    await writeFile(fault, `const fs = require('node:fs'); const write = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (String(file).endsWith('/gitconfig')) {
    if (${failure === "partial-write"}) write(file, '[user', { mode: 0o600 });
    throw new Error('fixture disk full');
  }
  return write(file, ...args);
};`);
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "available", env: { GH_TOKEN: "managed-token" } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const env = {
      ...process.env, ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "run-capability" }),
      PATH: `${bin}:${realBin}:${process.env.PATH}`,
    };
    const result = await exec(process.execPath, ["--require", fault, path.join(bin, "gh")], { cwd: root, env });
    expect(result.stdout).toBe("managed-token");
    expect(result.stderr).toContain("configuration_directory_unavailable");
    const git = (...args: string[]) => exec(process.execPath, ["--require", fault, path.join(bin, "git"), ...args], { cwd: root, env });
    expect((await git("status", "--porcelain", "--untracked-files=no")).stdout).toBe("");
    await expect(git("commit", "--allow-empty", "-m", "No default")).rejects.toMatchObject({ stderr: expect.stringContaining("Author identity unknown") });
    await git("-c", "user.name=Explicit", "-c", "user.email=explicit@example.test", "commit", "--allow-empty", "-m", "Explicit identity");
    expect((await exec("git", ["-C", root, "log", "-1", "--format=%an <%ae>|%cn <%ce>"])).stdout.trim())
      .toBe("Explicit <explicit@example.test>|Explicit <explicit@example.test>");
  });
  // The first broker request fails, the second succeeds: the managed token must still reach gh.
  it.each([
    ["connection drops before the response", (res: import("node:http").ServerResponse) => { res.socket?.destroy(); }],
    ["body read fails mid-response", (res: import("node:http").ServerResponse) => {
      res.writeHead(200, {"content-type":"application/json"}); res.write('{"status":'); setTimeout(() => res.socket?.destroy(), 20);
    }],
  ])("retries when the %s and still uses managed credentials", async (_label, fail) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-retry-"));
    cleanups.push(() => rm(root, {recursive:true,force:true}));
    const bin = path.join(root,"managed"), realBin = path.join(root,"real");
    await mkdir(bin); await mkdir(realBin);
    await writeFile(path.join(bin,"gh"), githubLauncherSource(), {mode:0o700});
    await writeFile(path.join(realBin,"gh"), '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({token:process.env.GH_TOKEN ?? null}));', {mode:0o700});
    let requests = 0;
    const server = createServer((_req,res) => {
      requests++;
      if (requests === 1) return fail(res);
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({status:"available",env:{GH_TOKEN:"managed-token"}}));
    });
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const {port} = server.address() as {port:number};
    const result = await exec(path.join(bin,"gh"), [], {env:{...process.env,...githubBrokerEnvironment({GH_TOKEN:"host-token"},{url:`http://127.0.0.1:${port}`,token:"run-capability"}),PATH:`${bin}:${realBin}:${process.env.PATH}`}});
    expect(JSON.parse(result.stdout)).toEqual({token:"managed-token"});
    expect(requests).toBe(2);
    expect(result.stderr).not.toContain("broker_transport_unavailable");
    expect(result.stderr).not.toMatch(/host-token|run-capability/);
  });
  it("captures each command's identity and clears host credentials when the next person has none", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-launcher-test-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed"), realBin = path.join(root, "real"), repo = path.join(root, "repo");
    for (const dir of [bin, realBin, repo, path.join(bin, "gh-config")]) await mkdir(dir, { recursive: true });
    for (const name of ["git", "gh"]) await writeFile(path.join(bin, name), githubLauncherSource(), { mode: 0o700 });
    await writeFile(path.join(realBin, "gh"), `#!/usr/bin/env node
const {execFileSync}=require('node:child_process');
const identity=execFileSync('git',['var','GIT_AUTHOR_IDENT'],{encoding:'utf8'}).trim();
process.stdout.write(JSON.stringify({identity, token:process.env.GH_TOKEN ?? null, global:process.env.GIT_CONFIG_GLOBAL, config:process.env.GH_CONFIG_DIR}));
`, { mode: 0o700 });
    let user: string | null = "A", captures = 0;
    let heldCapture: (() => void) | null = null;
    let releaseCapture: (() => void) | null = null;
    const server = createServer((req, res) => {
      captures++;
      expect(req.headers.authorization).toBe("Bearer run-capability");
      const selected = user;
      res.setHeader("content-type", "application/json");
      const finish = () => res.end(JSON.stringify(selected ? { status: "available", env: {
        GH_TOKEN: `credential-${selected}`, GITHUB_TOKEN: `credential-${selected}`,
        GIT_AUTHOR_NAME: selected, GIT_AUTHOR_EMAIL: `${selected}@example.test`,
        GIT_COMMITTER_NAME: selected, GIT_COMMITTER_EMAIL: `${selected}@example.test`,
      } } : { status: "absent", env: {} }));
      if (heldCapture) { const captured = heldCapture; heldCapture = null; releaseCapture = finish; captured(); }
      else finish();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const address = server.address() as { port: number };
    const env: NodeJS.ProcessEnv = { ...process.env, ...githubBrokerEnvironment({
      GH_TOKEN: "ambient-host-token", GIT_AUTHOR_NAME: "Host", GIT_AUTHOR_EMAIL: "host@example.test",
    }, { url: `http://127.0.0.1:${address.port}`, token: "run-capability" }), PATH: `${bin}:${realBin}:${process.env.PATH}` };
    const git = async (...args: string[]) => (await exec(path.join(bin, "git"), args, { cwd: repo, env })).stdout.trim();
    await git("init");
    await git("config", "user.name", "Repository Author");
    await git("config", "user.email", "repository@example.test");
    await git("commit", "--allow-empty", "-m", "A");
    user = "B";
    await git("commit", "--allow-empty", "-m", "B");
    user = "A";
    await git("commit", "--allow-empty", "-m", "A again");
    expect(await git("log", "--format=%an <%ae>|%cn <%ce>" )).toBe("A <A@example.test>|A <A@example.test>\nB <B@example.test>|B <B@example.test>\nA <A@example.test>|A <A@example.test>");
    const before = captures;
    const gh = JSON.parse((await exec(path.join(bin, "gh"), [], { cwd: repo, env })).stdout);
    expect(gh.identity).toContain("A <A@example.test>");
    expect(gh.token).toBe("credential-A");
    expect(captures - before).toBe(1); // gh's child Git retains the same capture.
    const captured = new Promise<void>(resolve => { heldCapture = resolve; });
    const operationA = exec(path.join(bin, "gh"), [], { cwd: repo, env });
    await captured;
    user = "B";
    const operationB = JSON.parse((await exec(path.join(bin, "gh"), [], { cwd: repo, env })).stdout);
    releaseCapture!();
    const completedA = JSON.parse((await operationA).stdout);
    expect(completedA.token).toBe("credential-A");
    expect(operationB.token).toBe("credential-B");
    expect(completedA.config).not.toBe(operationB.config);
    user = null;
    await git("commit", "--allow-empty", "-m", "Local identity");
    expect(await git("log", "-1", "--format=%an <%ae>|%cn <%ce>"))
      .toBe("Repository Author <repository@example.test>|Repository Author <repository@example.test>");
    const anonymous = JSON.parse((await exec(path.join(bin, "gh"), [], { cwd: repo, env })).stdout);
    expect(anonymous.token).toBeNull();
    await git("config", "--unset", "user.name");
    await git("config", "--unset", "user.email");
    await git("commit", "--allow-empty", "-m", "Default identity after revocation");
    expect(await git("log", "-1", "--format=%an <%ae>|%cn <%ce>"))
      .toBe("Paperclip <noreply@paperclip.ing>|Paperclip <noreply@paperclip.ing>");
    expect(await git("status", "--porcelain")).toBe(""); // unrelated public/local Git still works
    expect(env.GH_TOKEN).toBe("");
    expect(env.GIT_AUTHOR_NAME).toBe("");
  });
  it("keeps local Git commands off the broker and still asks for the rest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-local-skip-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed");
    await mkdir(bin);
    await writeFile(path.join(bin, "git"), githubLauncherSource(), { mode: 0o700 });
    let posts = 0;
    const server = createServer((_req, res) => {
      posts++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "available", env: {
        GH_TOKEN: "managed-token", GIT_AUTHOR_NAME: "Managed", GIT_AUTHOR_EMAIL: "managed@example.test",
        GIT_COMMITTER_NAME: "Managed", GIT_COMMITTER_EMAIL: "managed@example.test",
      } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const env = { ...process.env, ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "run-capability" }), PATH: `${bin}:${process.env.PATH}` };
    const git = async (...args: string[]) => {
      const before = posts;
      const { stdout } = await exec(path.join(bin, "git"), args, { cwd: root, env }).catch(() => ({ stdout: "" }));
      return { stdout: stdout.trim(), posts: posts - before };
    };
    for (const args of [
      ["init", "-q", "repo"],
      ["-C", "repo", "status", "--short"],
      ["-C", "repo", "-c", "core.quotepath=off", "--no-pager", "diff"],
      ["--git-dir=repo/.git", "rev-parse", "--git-dir"],
      ["--git-dir", "repo/.git", "--work-tree", "repo", "status"],
      ["-C", "repo", "config", "user.useConfigOnly"],
      ["--version"],
    ]) expect((await git(...args)).posts, args.join(" ")).toBe(0);
    expect((await git("-C", "repo", "config", "user.useConfigOnly")).stdout).toBe("true");
    for (const args of [
      ["-C", "repo", "remote"],
      ["-C", "repo", "var", "GIT_AUTHOR_IDENT"],
      ["-C", "repo", "fetch", "--dry-run"],
      ["-C", "repo", "-c", "alias.noop=!true", "noop"],
      ["-C", "repo", "--unknown-option", "status"],
      ["-C"],
    ]) expect((await git(...args)).posts, args.join(" ")).toBe(1);
    expect((await git("-C", "repo", "var", "GIT_AUTHOR_IDENT")).stdout).toMatch(/^Managed <managed@example.test>/);
    expect((await git("-C", "repo", "commit", "--allow-empty", "-m", "Managed work")).posts).toBe(1);
    expect((await git("-C", "repo", "log", "-1", "--format=%an <%ae>")).stdout).toBe("Managed <managed@example.test>");
  }, 20_000);
  it.each([false, true])("lets a local git command fetch a private object with the managed credential only when Git asks (broker file: %s)", async brokerFile => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-lazy-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    // Git runs GIT_ASKPASS without a shell, so a quote and space in the path are safe.
    const bin = path.join(root, "it's managed"), realBin = path.join(root, "real");
    await mkdir(bin); await mkdir(realBin);
    const realGit = (await exec("sh", ["-c", "command -v git"])).stdout.trim();
    // Stands in for partial-clone lazy fetches: each one makes the real Git
    // child ask for credentials for a URL. Other commands run real Git.
    await writeFile(path.join(realBin, "git"), `#!${process.execPath}
const {spawnSync} = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "show") {
  const host = args[1] || "github.com";
  const fetches = Array.from({length: Number(args[2] || 1)}, () => spawnSync(${JSON.stringify(realGit)}, ["credential", "fill"], {env: process.env,
    input: "protocol=https\\nhost=" + host + "\\npath=org/private.git\\n\\n", encoding: "utf8"}));
  process.stdout.write(JSON.stringify({status: Math.max(...fetches.map(result => result.status)), stdout: fetches.map(result => result.stdout),
    operation: process.env.PAPERCLIP_GITHUB_OPERATION_ACTIVE, token: process.env.PAPERCLIP_GIT_TOKEN ?? null}));
  process.exit(0);
}
process.exit(spawnSync(${JSON.stringify(realGit)}, args, {stdio: "inherit"}).status ?? 1);
`, { mode: 0o700 });
    await writeFile(path.join(bin, "git"), githubLauncherSource({ brokerFile }), { mode: 0o700 });
    let posts = 0;
    const server = createServer((_req, res) => {
      posts++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "available", env: { PAPERCLIP_GIT_TOKEN: "managed-token", GH_TOKEN: "managed-token" } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const broker = { url: `http://127.0.0.1:${port}`, token: "run-capability" };
    if (brokerFile) await writeFile(path.join(bin, "broker.json"), JSON.stringify(broker), { mode: 0o600 });
    const env = { ...process.env, ...githubBrokerEnvironment({}, brokerFile ? { url: "", token: "" } : broker),
      GH_CONFIG_DIR: path.join(root, "config"), PATH: `${bin}${path.delimiter}${realBin}${path.delimiter}${process.env.PATH}` };
    const git = async (...args: string[]) => (await exec(path.join(bin, "git"), args, { cwd: root, env, timeout: 10_000 })).stdout;

    await exec(realGit, ["init", "-q", root]);
    await git("status", "--porcelain");
    expect(posts).toBe(0);

    // One operation asks the broker once, however many objects it fetches.
    const fetched = JSON.parse(await git("show", "github.com", "3"));
    expect(fetched).toMatchObject({ status: 0, operation: "local", token: null });
    expect(fetched.stdout).toEqual(Array(3).fill("protocol=https\nhost=github.com\nusername=x-access-token\npassword=managed-token\n"));
    expect(posts).toBe(1);
    expect(JSON.parse(await git("show")).stdout).toEqual(["protocol=https\nhost=github.com\nusername=x-access-token\npassword=managed-token\n"]);
    expect(posts).toBe(2);

    // Another host gets no answer and causes no broker request.
    const other = JSON.parse(await git("show", "example.test"));
    expect(other.status).not.toBe(0);
    expect(other.stdout).toEqual([""]);
    expect(posts).toBe(2);
    await expect(exec(path.join(bin, "git"), ["Password for 'https://x-access-token@github.com.example.test': "],
      { env: { ...env, PAPERCLIP_GITHUB_OPERATION_ACTIVE: "local" } })).rejects.toMatchObject({ code: 1, stdout: "" });
    expect(posts).toBe(2);
  }, 20_000);

  it("gives Git the launcher as askpass only for local commands of a connected launcher", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-lazy-scope-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed"), anonymousBin = path.join(root, "anonymous"), realBin = path.join(root, "real");
    await mkdir(bin); await mkdir(anonymousBin); await mkdir(realBin);
    await writeFile(path.join(bin, "git"), githubLauncherSource(), { mode: 0o700 });
    await writeFile(path.join(anonymousBin, "git"), githubLauncherSource({ anonymous: true }), { mode: 0o700 });
    await writeFile(path.join(realBin, "git"), `#!${process.execPath}
process.stdout.write(JSON.stringify({askpass: process.env.GIT_ASKPASS ?? null, operation: process.env.PAPERCLIP_GITHUB_OPERATION_ACTIVE}));
`, { mode: 0o700 });
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "available", env: { PAPERCLIP_GIT_TOKEN: "managed-token" } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const base = { ...process.env, ...githubBrokerEnvironment({}, { url: `http://127.0.0.1:${port}`, token: "run-capability" }) };
    const run = async (launcherBin: string, args: string[], extra: Record<string, string> = {}) => JSON.parse((await exec(
      path.join(launcherBin, "git"), args, { cwd: root, env: { ...base, ...extra,
        PATH: `${launcherBin}${path.delimiter}${realBin}${path.delimiter}${process.env.PATH}` } })).stdout);
    expect(await run(bin, ["show"])).toEqual({ askpass: path.join(await realpath(bin), "git"), operation: "local" });
    expect(await run(bin, ["fetch"])).toEqual({ askpass: null, operation: "1" });
    expect(await run(anonymousBin, ["show"])).toEqual({ askpass: null, operation: "local" });
    expect(await run(bin, ["show"], { PAPERCLIP_GITHUB_BROKER_TOKEN: "" })).toEqual({ askpass: null, operation: "local" });
    // Only a prompt inside a local operation, which holds no credential, may run the launcher again.
    for (const [operation, args] of [["1", ["Password for 'https://x-access-token@github.com': "]], ["local", ["show"]],
      ["local", ["Password for 'https://github.com': ", "extra"]]] as const) {
      await expect(exec(path.join(bin, "git"), [...args], { env: { ...base, PAPERCLIP_GITHUB_OPERATION_ACTIVE: operation,
        PATH: `${bin}${path.delimiter}${realBin}${path.delimiter}${process.env.PATH}` } }))
        .rejects.toMatchObject({ code: 126, stderr: expect.stringContaining("launcher_recursion_rejected") });
    }
  });

});

it("captures the current task broker file once per invocation and never falls back to inherited authority", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-task-github-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed"), real = path.join(root, "real");
  await mkdir(bin); await mkdir(real);
  await writeFile(path.join(bin, "gh"), githubLauncherSource({ brokerFile: true }), { mode: 0o700 });
  await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");\n', { mode: 0o700 });
  const captured: string[] = [];
  const server = createServer((req, res) => {
    captured.push(req.headers.authorization!);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "available", env: { GH_TOKEN: req.headers.authorization!.slice(7) + "-credential" } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const env = { ...process.env, PATH: `${bin}:${real}:${process.env.PATH}`, GH_TOKEN: "ambient-secret",
    PAPERCLIP_GITHUB_BROKER_URL: url, PAPERCLIP_GITHUB_BROKER_TOKEN: "stale-capability", PAPERCLIP_API_KEY: "unrelated-api-key" };
  const run = () => exec(path.join(bin, "gh"), [], { env });
  for (const token of ["first-run", "next-run"]) {
    await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url, token }));
    expect((await run()).stdout).toBe(token + "-credential");
  }
  await rm(path.join(bin, "broker.json"));
  expect((await run()).stdout).toBe("anonymous");
  expect(captured).toEqual(["Bearer first-run", "Bearer next-run"]);
});

describe.runIf(process.platform === "win32")("managed GitHub launchers on Windows", () => {
  async function windowsFixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-windows-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const managed = path.join(root, "managed"), first = path.join(root, "first"), second = path.join(root, "second");
    for (const dir of [managed, first, second]) await mkdir(dir);
    await writeFile(path.join(managed, "gh"), githubLauncherSource());
    const argv = path.join(root, "argv.cjs");
    await writeFile(argv, "process.stdout.write(JSON.stringify({ args: process.argv.slice(2), token: process.env.GH_TOKEN || null }))");
    const env: NodeJS.ProcessEnv = { ...process.env, ...githubBrokerEnvironment({}, { url: "", token: "" }),
      GH_CONFIG_DIR: path.join(root, "config"),
      PATH: [managed, first, second, path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(path.delimiter) };
    delete env.PAPERCLIP_GITHUB_OPERATION_ACTIVE;
    const gh = (...args: string[]) => exec(process.execPath, [path.join(managed, "gh"), ...args], { env, cwd: root, timeout: 20_000 });
    const forwarder = `@echo off\r\n"${process.execPath}" "${argv}" %*\r\n`;
    return { root, first, second, gh, forwarder, env };
  }

  it.each(["gh.cmd", "gh.CMD", "gh.bat", "gh.BAT"])("runs a %s tool and passes harmless arguments", async file => {
    const { first, gh, forwarder } = await windowsFixture();
    await writeFile(path.join(first, file), forwarder);
    const result = await gh("--version");
    expect(JSON.parse(result.stdout)).toEqual({ args: ["--version"], token: null });
    expect(result.stderr).not.toContain("launcher_setup_failed");
  });

  it("discards relative PATH entries instead of executing a tool planted in the working directory", async () => {
    const { root, first, gh, env } = await windowsFixture();
    await writeFile(path.join(root, "gh.cmd"), "@echo off\r\necho planted\r\n");
    await writeFile(path.join(first, "gh.cmd"), "@echo off\r\necho trusted\r\n");
    for (const entry of ["", ".", "relative"]) {
      env.PATH = [entry, first].join(path.delimiter);
      expect((await gh()).stdout.trim()).toBe("trusted");
    }
  });

  it("removes mixed-case inherited credentials before running a batch tool", async () => {
    const { first, gh, env } = await windowsFixture();
    env.Gh_Token = "fake-host-token";
    env.git_askpass = "fake-host-askpass";
    await writeFile(path.join(first, "gh.cmd"), "@echo off\r\nset GH_TOKEN\r\nset GIT_ASKPASS\r\nexit /b 0\r\n");
    const output = (await gh()).stdout;
    expect(output).not.toContain("fake-host-token");
    expect(output).not.toContain("fake-host-askpass");
    const filtered = githubBrokerEnvironment({ Gh_Token: "fake", git_askpass: "fake" }, { url: "", token: "" });
    expect(filtered).not.toHaveProperty("Gh_Token");
    expect(filtered).not.toHaveProperty("git_askpass");
  });

  it("follows PATH order before PATHEXT order", async () => {
    const { first, second, gh } = await windowsFixture();
    await writeFile(path.join(first, "gh.cmd"), "@echo off\r\necho first-cmd\r\n");
    await writeFile(path.join(second, "gh.bat"), "@echo off\r\necho second-bat\r\n");
    expect((await gh()).stdout.trim()).toBe("first-cmd");
    await writeFile(path.join(first, "gh.bat"), "@echo off\r\necho first-bat\r\n");
    expect((await gh()).stdout.trim()).toBe("first-bat");
  });

  it("passes cmd.exe metacharacters to a batch tool as data, never as commands", async () => {
    const { root, first, gh, forwarder } = await windowsFixture();
    await writeFile(path.join(first, "gh.cmd"), forwarder);
    const marker = path.join(root, "injected.txt");
    const args = ["plain", "a b", "", " ", `x&echo injected>${marker}`, "|", "a|b", "<in", ">out", "(", ")", "^", "^^",
      "%PATH%", "%%", "!PATH!", "\"", "\"\"", "q\"uote", "\\", "trail\\", "trail\\\\", "\\\"",
      `a\\"&echo injected>${marker}&\\"`, `"&echo injected>${marker}&"`, "*", "?", "a,b", "a;b", "a=b", "%~dp0", "%1", "%*", "ünicode-ação"];
    expect(JSON.parse((await gh(...args)).stdout).args).toEqual(args);
    await expect(readFile(marker)).rejects.toThrow();
  });

  it("keeps arguments as data when the batch tool enables delayed expansion itself", async () => {
    const { root, first, gh } = await windowsFixture();
    const argv = path.join(root, "argv.cjs");
    await writeFile(path.join(first, "gh.cmd"),
      `@echo off\r\nsetlocal EnableDelayedExpansion\r\n"${process.execPath}" "${argv}" %*\r\n`);
    const marker = path.join(root, "injected.txt");
    const args = ["plain", `!x!&echo injected>${marker}`, `x&echo injected>${marker}`,
      `"&echo injected>${marker}&"`, "^!", "|", "%PATH%"];
    expect(JSON.parse((await gh(...args)).stdout).args).toEqual(["plain", `&echo injected>${marker}`,
      `x&echo injected>${marker}`, `"&echo injected>${marker}&"`, "!", "|", "%PATH%"]);
    await expect(readFile(marker)).rejects.toThrow();
  });

  it("refuses line breaks for batch tools instead of letting cmd.exe split them", async () => {
    const { first, gh, forwarder } = await windowsFixture();
    await writeFile(path.join(first, "gh.cmd"), forwarder);
    await expect(gh("line\nbreak")).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: expect.stringContaining("batch_argument_rejected") });
  });

  it("refuses arguments that would overflow the cmd.exe command line", async () => {
    const { first, gh, forwarder } = await windowsFixture();
    await writeFile(path.join(first, "gh.cmd"), forwarder);
    await expect(gh("x".repeat(9000))).rejects.toMatchObject({ code: 1, stdout: "",
      stderr: expect.stringContaining("batch_command_too_long") });
  });

  it.each(["."])("never resolves cmd.exe from a %j SystemRoot", async systemRoot => {
    const { root, first, gh, forwarder, env } = await windowsFixture();
    await writeFile(path.join(first, "gh.cmd"), forwarder);
    await mkdir(path.join(root, systemRoot, "System32"), { recursive: true });
    await copyFile(process.execPath, path.join(root, systemRoot, "System32", "cmd.exe"));
    for (const key of Object.keys(env)) if (key.toLowerCase() === "systemroot") delete env[key];
    env.SystemRoot = systemRoot;
    expect(JSON.parse((await gh("safe")).stdout).args).toEqual(["safe"]);
  });
});

// A control-plane restart stops the task's broker while its provider keeps
// running. The replacement broker is published to broker.json a few seconds later.
// An HTTP/2 gateway can outlive its controller and answer 503 instead of refusing.
// The replacement file can also be read while it is only partly written.
it.each(["closed port", "bridge unavailable", "partly written broker file"])(
  "waits for a replacement task broker instead of running without credentials (%s)", async (outage) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-task-github-outage-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed"), real = path.join(root, "real");
  await mkdir(bin); await mkdir(real);
  await writeFile(path.join(bin, "gh"), githubLauncherSource({ brokerFile: true }), { mode: 0o700 });
  await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");\n', { mode: 0o700 });
  const stopped = createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "bridge_unavailable" }));
  });
  await new Promise<void>(resolve => stopped.listen(0, "127.0.0.1", resolve));
  const stoppedUrl = `http://127.0.0.1:${(stopped.address() as { port: number }).port}`;
  if (outage === "bridge unavailable") cleanups.push(() => new Promise<void>(resolve => stopped.close(() => resolve())));
  else await new Promise<void>(resolve => stopped.close(() => resolve()));
  const replacement = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "available", env: { GH_TOKEN: req.headers.authorization!.slice(7) + "-credential" } }));
  });
  await new Promise<void>(resolve => replacement.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => replacement.close(() => resolve())));
  const replacementUrl = `http://127.0.0.1:${(replacement.address() as { port: number }).port}`;
  await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url: stoppedUrl, token: "stopped-run" }));
  const operation = exec(path.join(bin, "gh"), [], { env: { ...process.env, PATH: `${bin}:${real}:${process.env.PATH}` } });
  if (outage === "partly written broker file") {
    await new Promise(resolve => setTimeout(resolve, 1000));
    await writeFile(path.join(bin, "broker.json"), '{"url":');
  }
  await new Promise(resolve => setTimeout(resolve, outage === "partly written broker file" ? 2000 : 3000));
  await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url: replacementUrl, token: "reattached-run" }));
  const result = await operation;
  expect(result.stdout).toBe("reattached-run-credential");
  expect(result.stderr).not.toContain("continuing without managed credentials");
  expect(result.stderr).not.toMatch(/stopped-run|reattached-run/);
}, 20_000);

// A failed replacement bridge publishes empty broker values instead of removing the file.
it.each(["removed", "emptied"])("stops waiting for an unreachable task broker once its broker file is %s", async (ending) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-task-github-ended-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed"), real = path.join(root, "real");
  await mkdir(bin); await mkdir(real);
  await writeFile(path.join(bin, "gh"), githubLauncherSource({ brokerFile: true }), { mode: 0o700 });
  await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");\n', { mode: 0o700 });
  const stopped = createServer();
  await new Promise<void>(resolve => stopped.listen(0, "127.0.0.1", resolve));
  const stoppedUrl = `http://127.0.0.1:${(stopped.address() as { port: number }).port}`;
  await new Promise<void>(resolve => stopped.close(() => resolve()));
  await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url: stoppedUrl, token: "ended-run" }));
  const started = Date.now();
  const operation = exec(path.join(bin, "gh"), [], { env: { ...process.env, PATH: `${bin}:${real}:${process.env.PATH}` } });
  await new Promise(resolve => setTimeout(resolve, 2500));
  if (ending === "removed") await rm(path.join(bin, "broker.json"));
  else await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url: "", token: "" }));
  const result = await operation;
  expect(result.stdout).toBe("anonymous");
  expect(result.stderr).toContain("broker_transport_unavailable");
  expect(Date.now() - started).toBeLessThan(10_000);
}, 20_000);

it.each([401, 403])("does not wait when the task broker denies the capability (%s)", async (status) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-task-github-denied-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed"), real = path.join(root, "real");
  await mkdir(bin); await mkdir(real);
  await writeFile(path.join(bin, "gh"), githubLauncherSource({ brokerFile: true }), { mode: 0o700 });
  await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");\n', { mode: 0o700 });
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.writeHead(status); res.end(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url, token: "denied-run" }));
  const started = Date.now();
  const result = await exec(path.join(bin, "gh"), [], { env: { ...process.env, PATH: `${bin}:${real}:${process.env.PATH}` } });
  expect(result.stdout).toBe("anonymous");
  expect(result.stderr).toContain("capability_rejected");
  expect(requests).toBe(1);
  expect(Date.now() - started).toBeLessThan(3000);
});

it("keeps intentionally anonymous launchers silent on git and gh operations while isolating ambient credentials", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-github-anonymous-silent-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed"), real = path.join(root, "real"), repo = path.join(root, "repo");
  await mkdir(bin); await mkdir(real);
  await exec("git", ["init", "-q", repo]);
  for (const name of ["git", "gh"]) {
    await writeFile(path.join(bin, name), githubLauncherSource({ anonymous: true }), { mode: 0o700 });
  }
  await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");\n', { mode: 0o700 });
  const env = { ...process.env, ...githubBrokerEnvironment({
    GH_TOKEN: "ambient-secret", GIT_AUTHOR_NAME: "Ambient", GIT_AUTHOR_EMAIL: "ambient@example.test",
  }, { url: "", token: "" }), PATH: `${bin}:${real}:${process.env.PATH}` };
  const ghResult = await exec(path.join(bin, "gh"), ["auth", "status"], { env });
  expect(ghResult.stdout).toBe("anonymous");
  expect(ghResult.stderr).toBe("");
  const commitResult = await exec(path.join(bin, "git"), ["-C", repo, "commit", "--allow-empty", "-qm", "Anonymous local work"], { env });
  expect(commitResult.stderr).toBe("");
  expect((await exec("git", ["-C", repo, "log", "-1", "--format=%an <%ae>"])).stdout.trim()).toBe("Paperclip <noreply@paperclip.ing>");
});

it("keeps broker-file launchers silent only when broker.json explicitly marks anonymous mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-task-github-anonymous-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed"), real = path.join(root, "real");
  await mkdir(bin); await mkdir(real);
  await writeFile(path.join(bin, "gh"), githubLauncherSource({ brokerFile: true }), { mode: 0o700 });
  await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.GH_TOKEN || "anonymous");\n', { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${real}:${process.env.PATH}`, GH_TOKEN: "ambient-secret" };
  await writeFile(path.join(bin, "broker.json"), JSON.stringify({ anonymous: true, url: "", token: "" }));
  const anonymousResult = await exec(path.join(bin, "gh"), ["auth", "status"], { env });
  expect(anonymousResult.stdout).toBe("anonymous");
  expect(anonymousResult.stderr).toBe("");
  // A failed bridge publishes empty url/token without anonymous:true and still reports capability_missing.
  await writeFile(path.join(bin, "broker.json"), JSON.stringify({ url: "", token: "" }));
  const failedBridgeResult = await exec(path.join(bin, "gh"), ["auth", "status"], { env });
  expect(failedBridgeResult.stdout).toBe("anonymous");
  expect(failedBridgeResult.stderr).toContain("capability_missing");
});

it.each(["--version", "--help", "-h", "version", "help"])(
  "runs local gh %j without calling the broker or reporting missing capabilities",
  async (arg) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-gh-local-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = path.join(root, "managed"), real = path.join(root, "real");
    await mkdir(bin); await mkdir(real);
    await writeFile(path.join(bin, "gh"), githubLauncherSource(), { mode: 0o700 });
    await writeFile(path.join(real, "gh"), '#!/usr/bin/env node\nprocess.stdout.write("gh-local-ok");\n', { mode: 0o700 });
    let requests = 0;
    const server = createServer((_req, res) => { requests++; res.writeHead(500); res.end(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    for (const broker of [{ url: "", token: "" }, { url: `http://127.0.0.1:${port}`, token: "run-capability" }]) {
      const env = { ...process.env, ...githubBrokerEnvironment({}, broker), PATH: `${bin}:${real}:${process.env.PATH}` };
      const result = await exec(path.join(bin, "gh"), [arg], { env });
      expect(result.stdout).toBe("gh-local-ok");
      expect(result.stderr).toBe("");
    }
    expect(requests).toBe(0);
  },
);
