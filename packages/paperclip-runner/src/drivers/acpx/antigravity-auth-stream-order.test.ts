import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const setup = vi.hoisted(() => ({ verify: vi.fn(), spawn: vi.fn(), close: vi.fn(), retire: vi.fn() }));
vi.mock("./antigravity-installation.js", () => ({ antigravityNativeDistributionSpec: () => ({ pinned: true }) }));
vi.mock("./installation-integrity.js", () => ({ verifyNativeAcpxInstallation: setup.verify }));
vi.mock("./antigravity-process.js", async importOriginal => ({
  ...await importOriginal<typeof import("./antigravity-process.js")>(),
  retireAntigravityProcess: setup.retire,
}));
import { ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE, startAntigravityBrowserLogin } from "./antigravity-auth.js";

const clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const scopes = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/aicode",
  "openid",
];
const authorizationUrl = "https://accounts.google.com/o/oauth2/auth?" + new URLSearchParams({
  client_id: clientId,
  response_type: "code",
  redirect_uri: "https://antigravity.google/oauth-callback",
  scope: scopes.join(" "),
  state: "fixture_state_0123456789",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  access_type: "offline",
  prompt: "consent",
});
const cliTokenJson = JSON.stringify({
  token: {
    access_token: "synthetic-access-token",
    token_type: "Bearer",
    refresh_token: "synthetic-refresh-token",
    expiry: "2099-01-01T00:00:00Z",
  },
  auth_method: "consumer",
});

const roots: string[] = [];
const physicalChildren: ChildProcess[] = [];

afterEach(async () => {
  for (const child of physicalChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
    }
  }
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

type Mode = "stdout-url" | "stderr-url" | "wrong-url" | "duplicate-url" | "retirement-failure" | "credential-failure" | "nonzero-exit";

async function fixture(mode: Mode) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-stream-test-")));
  roots.push(home);
  await mkdir(join(home, ANTIGRAVITY_CLI_TOKEN_DIR), { mode: 0o700 });
  await writeFile(join(home, ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE), cliTokenJson, { mode: 0o600 });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
  });

  setup.close.mockResolvedValue(undefined);
  setup.retire.mockImplementation(async (_child, closed: Promise<void>) => {
    await Promise.resolve();
    child.emit("close", mode === "nonzero-exit" ? 1 : 0, null);
    await closed;
  });
  if (mode === "retirement-failure") setup.retire.mockImplementationOnce(async () => { throw new Error("synthetic-private-marker"); });
  setup.spawn.mockImplementation(() => {
    queueMicrotask(() => {
      const url = mode === "wrong-url" ? "https://example.invalid/synthetic-private-marker" : authorizationUrl;
      const stream = mode === "stderr-url" ? stderr : stdout;
      stream.write(`  ${url}\n`);
      if (mode === "duplicate-url") stream.write(`  ${url}\n`);
      if (mode === "nonzero-exit") {
        stderr.write("couldn't log in: synthetic-private-marker\n");
        child.emit("close", 1, null);
      } else {
        child.emit("close", 0, null);
      }
    });
    return child;
  });
  setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
  const fetch = vi.fn(async (url: string) => {
    if (mode === "credential-failure") return new Response(null, { status: 401 });
    if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ email: "person@example.test", email_verified: true });
    throw new Error("Unexpected network request");
  });
  vi.stubGlobal("fetch", fetch);
  return { home, fetch };
}

describe("Antigravity login cross-stream completion", () => {
  it.each(["stdout-url", "stderr-url"] as const)("accepts the authorization URL over %s", async mode => {
    const { home, fetch } = await fixture(mode);
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.outcome).toBeDefined());
    expect(login.outcome).toBe("success");
    expect(login.authorizationUrl).toBe(authorizationUrl);
    expect(setup.retire).toHaveBeenCalledOnce();
    expect(setup.close).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(1);
    await login.abort();
  });

  it.each(["wrong-url", "duplicate-url", "retirement-failure", "credential-failure", "nonzero-exit"] as const)("keeps %s failures closed and private", async mode => {
    const { home, fetch } = await fixture(mode);
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.outcome).toBeDefined());
    expect(login.outcome).toBe("failure");
    expect(login.error).toBe("Google sign-in did not complete. Start sign-in again.");
    expect(login.error).not.toContain("synthetic-private-marker");
    await login.abort();
    expect(setup.close).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(mode === "credential-failure" ? 1 : 0);
    if (mode === "wrong-url") expect(login.authorizationUrl).toBeUndefined();
  });

  it.each(["valid", "invalid", "duplicate"] as const)("handles %s chunked URL output from a real child process", async mode => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-real-stream-")));
    roots.push(home);
    const peer = join(home, "peer.cjs");
    await writeFile(peer, `
const fs = require('node:fs');
const path = require('node:path');
const home = process.argv[2], mode = process.argv[3];
const url = mode === 'invalid' ? 'https://example.invalid/synthetic-private-marker' : ${JSON.stringify(authorizationUrl)};
const line = '  ' + url + '\\n';
process.stdout.write(line.slice(0, 30));
setTimeout(() => {
  process.stdout.write(line.slice(30));
  if (mode === 'duplicate') process.stdout.write(line);
  fs.mkdirSync(path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_FILE)}), ${JSON.stringify(cliTokenJson)}, { mode: 0o600 });
  process.exit(0);
}, 10);
`);
    setup.spawn.mockImplementation((_args, options) => {
      const child = spawn(process.execPath, [peer, home, mode], { ...options, detached: true });
      physicalChildren.push(child);
      return child;
    });
    setup.close.mockResolvedValue(undefined);
    setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
    const realProcess = await vi.importActual<typeof import("./antigravity-process.js")>("./antigravity-process.js");
    setup.retire.mockImplementation(realProcess.retireAntigravityProcess);
    const fetch = vi.fn(async (url: string) => {
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ email: "person@example.test", email_verified: true });
      throw new Error("Unexpected network request");
    });
    vi.stubGlobal("fetch", fetch);

    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.outcome).toBeDefined(), { timeout: 5_000 });
    expect(login.outcome).toBe(mode === "valid" ? "success" : "failure");
    await vi.waitFor(() => expect(setup.close).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(fetch).toHaveBeenCalledTimes(mode === "valid" ? 1 : 0);
    if (mode === "valid") {
      expect(login.authorizationUrl).toBe(authorizationUrl);
      expect(JSON.parse(await readFile(join(home, "antigravity-acp", "acp_token.json"), "utf8")).refresh_token).toBe("synthetic-refresh-token");
    } else {
      expect(login.error).toBe("Google sign-in did not complete. Start sign-in again.");
      expect(login.error).not.toContain("synthetic-private-marker");
      if (mode === "invalid") expect(login.authorizationUrl).toBeUndefined();
    }
    await login.abort();
    expect(setup.close).toHaveBeenCalledOnce();
  }, 15_000);
});
