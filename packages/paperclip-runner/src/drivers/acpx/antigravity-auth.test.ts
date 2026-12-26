import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const setup = vi.hoisted(() => ({ spawn: vi.fn(), close: vi.fn(async () => undefined), verify: vi.fn(), spec: vi.fn((..._args: unknown[]) => ({ pinned: true })) }));
vi.mock("./antigravity-installation.js", () => ({ antigravityNativeDistributionSpec: setup.spec }));
vi.mock("./installation-integrity.js", () => ({ verifyNativeAcpxInstallation: setup.verify }));
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import {
  ANTIGRAVITY_CLI_TOKEN_DIR,
  ANTIGRAVITY_CLI_TOKEN_FILE,
  antigravityCliStoredTokenFromCanonical,
  canonicalAntigravityCredentialFromCliToken,
  sanitizeAntigravityCredential,
  startAntigravityBrowserLogin,
  validateAntigravityAuthorizationUrl,
  verifyAntigravityCredential,
} from "./antigravity-auth.js";

const CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const LEGACY_CREDENTIAL = {
  client_id: CLIENT_ID,
  client_secret: "fixture-client-secret",
  refresh_token: "fixture-refresh-token",
  token_uri: "https://oauth2.googleapis.com/token",
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/aicode",
  ],
  project_id: "fixture-project",
};
const CLI_SCOPES = [
  ...LEGACY_CREDENTIAL.scopes,
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];
const CONSUMER_CREDENTIAL = {
  client_id: CLIENT_ID,
  refresh_token: "fixture-cli-refresh-token",
  token_uri: "https://oauth2.googleapis.com/token",
  scopes: [...LEGACY_CREDENTIAL.scopes, "openid"],
  auth_method: "consumer",
};
const CLI_TOKEN_DOC = {
  token: {
    access_token: "fixture-cli-access-token",
    token_type: "Bearer",
    refresh_token: "fixture-cli-refresh-token",
    expiry: "2099-01-01T00:00:00Z",
  },
  auth_method: "consumer",
};

function cliAuthorizationUrl(state = "fixture_state_0123456789") {
  return "https://accounts.google.com/o/oauth2/auth?" + new URLSearchParams({
    access_type: "offline",
    client_id: CLIENT_ID,
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    prompt: "consent",
    redirect_uri: "https://antigravity.google/oauth-callback",
    response_type: "code",
    scope: CLI_SCOPES.join(" "),
    state,
  });
}

function loopbackAuthorizationUrl(state = "fixture_state_0123456789") {
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: "http://127.0.0.1:18973/",
    scope: LEGACY_CREDENTIAL.scopes.join(" "),
    state,
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
  });
}

const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
    }
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function fixture(mode = "success", stateToken = "fixture_state_0123456789", idTokenEmail?: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-login-test-")));
  roots.push(home);
  const peer = join(home, "peer.cjs");
  const authUrl = cliAuthorizationUrl(stateToken);
  const tokenDoc = idTokenEmail === undefined ? CLI_TOKEN_DOC : { ...CLI_TOKEN_DOC, id_token_email: idTokenEmail };
  await writeFile(peer, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.argv[2], mode = process.argv[3];
if (mode === 'stubborn') {
  process.on('SIGTERM', () => {});
  const child = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' });
  fs.writeFileSync(path.join(home, 'descendant.pid'), String(child.pid));
}
if (mode === 'exit-early') {
  process.exit(1);
}
const url = mode === 'bad-url' ? 'https://example.invalid/steal' : ${JSON.stringify(authUrl)};
const banner = 'Open this link in a browser to log in with Google:\\n\\n  ' + url + '\\n\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n';
if (mode === 'stderr-url') {
  process.stderr.write(banner);
} else {
  process.stdout.write(banner.slice(0, 65));
  process.stdout.write(banner.slice(65));
}
if (mode === 'duplicate-url') {
  process.stdout.write('  ' + url + '\\n');
}
if (mode === 'error') {
  process.stderr.write("couldn't log in: fixture-secret-marker\\n");
  process.exit(1);
}
if (mode === 'auto-complete') {
  fs.mkdirSync(path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}), { mode: 0o700, recursive: true });
  fs.writeFileSync(path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_FILE)}), ${JSON.stringify(JSON.stringify(tokenDoc))}, { mode: 0o600 });
  process.exit(0);
}
const reader = readline.createInterface({ input: process.stdin });
reader.on('line', line => {
  fs.writeFileSync(path.join(home, 'received-stdin.txt'), line);
  if (mode === 'exchange-fail') {
    process.stderr.write("couldn't log in: token exchange failed: sensitive-fixture-body\\n");
    process.exit(1);
  }
  if (mode === 'blocked' || mode === 'bad-url' || mode === 'stubborn' || mode === 'retained') return;
  const dirMode = mode === 'agy-0755-dir' ? 0o755 : 0o700;
  fs.mkdirSync(path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}), { mode: dirMode, recursive: true });
  fs.writeFileSync(path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_FILE)}), ${JSON.stringify(JSON.stringify(tokenDoc))}, { mode: 0o600 });
  process.stdout.write('Logged in successfully.\\n');
  process.exit(0);
});
reader.on('close', () => {
  if (mode === 'stubborn' || mode === 'retained') setInterval(() => {}, 1000);
  else process.exit(mode === 'blocked' ? 0 : 1);
});
`);
  setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
  setup.spawn.mockImplementation((_args, options) => {
    const child = spawn(process.execPath, [peer, home, mode], { ...options, detached: true });
    children.push(child);
    return child;
  });
  return home;
}

function googleUserinfo(emailVerified = true, expectedAccessToken = "fixture-cli-access-token") {
  return vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") {
      expect(options.redirect).toBe("error");
      expect(String(options.body)).toContain("grant_type=refresh_token");
      return new Response(JSON.stringify({ access_token: "fixture-access-token", refresh_token: "fixture-rotated-refresh", token_type: "Bearer" }));
    }
    expect(url).toBe("https://www.googleapis.com/oauth2/v3/userinfo");
    expect(options.headers).toEqual({ Authorization: `Bearer ${expectedAccessToken}` });
    return new Response(JSON.stringify({ email: "person@example.test", email_verified: emailVerified }));
  });
}

describe("Antigravity setup-only Google authentication (agy acp --login)", () => {
  it.each(["network", "unverified"])("preserves an OAuth rotation when userinfo %s verification fails for legacy credentials", async failure => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-rotation-test-")));
    roots.push(home);
    await mkdir(join(home, "antigravity-acp"), { mode: 0o700 });
    const token = join(home, "antigravity-acp", "acp_token.json");
    await writeFile(token, JSON.stringify(LEGACY_CREDENTIAL), { mode: 0o600 });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ access_token: "fixture-access-token", refresh_token: "fixture-newest-rotation", token_type: "Bearer" }));
    if (failure === "network") fetch.mockRejectedValueOnce(new Error("fixture userinfo unavailable"));
    else fetch.mockResolvedValueOnce(Response.json({ email: "person@example.test", email_verified: false }));
    vi.stubGlobal("fetch", fetch);
    await expect(verifyAntigravityCredential(home)).rejects.toThrow();
    expect(JSON.parse(await readFile(token, "utf8")).refresh_token).toBe("fixture-newest-rotation");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("verifies and persists rotated consumer credentials without a pre-existing antigravity-cli directory", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-consumer-verify-")));
    roots.push(home);
    await mkdir(join(home, "antigravity-acp"), { mode: 0o700 });
    const token = join(home, "antigravity-acp", "acp_token.json");
    await writeFile(token, JSON.stringify(CONSUMER_CREDENTIAL), { mode: 0o600 });

    // Fake `agy acp` peer that refreshes the staged CLI token on `session/new` without running any prompt.
    const peer = join(home, "refresh-peer.cjs");
    await writeFile(peer, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    const cliTokenPath = path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_FILE)});
    const staged = JSON.parse(fs.readFileSync(cliTokenPath, 'utf8'));
    if (staged.token.refresh_token !== 'fixture-cli-refresh-token') process.exit(2);
    fs.writeFileSync(cliTokenPath, JSON.stringify({
      token: {
        access_token: 'fixture-refreshed-access-token',
        token_type: 'Bearer',
        refresh_token: 'fixture-rotated-consumer-refresh',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'consumer',
    }), { mode: 0o600 });
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-refresh' } }) + '\\n');
    return;
  }
});
`);
    setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
    setup.spawn.mockImplementation((_args, options) => {
      const child = spawn(process.execPath, [peer, home], { ...options, detached: true });
      children.push(child);
      return child;
    });
    const fetch = googleUserinfo(true, "fixture-refreshed-access-token");
    vi.stubGlobal("fetch", fetch);

    const verified = await verifyAntigravityCredential(home);
    expect(verified.accountEmail).toBe("person@example.test");
    expect(JSON.parse(verified.credential)).toEqual({
      ...CONSUMER_CREDENTIAL,
      refresh_token: "fixture-rotated-consumer-refresh",
    });
    expect(JSON.parse(await readFile(token, "utf8")).refresh_token).toBe("fixture-rotated-consumer-refresh");
    await expect(access(join(home, ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(setup.close).toHaveBeenCalledOnce();
  }, 15_000);

  it("relays a validated callback URL to agy acp --login, converts the CLI token to canonical acp_token.json, and caches verification", async () => {
    const stateToken = `callback_state_${Date.now()}`;
    const home = await fixture("success", stateToken);
    const fetch = googleUserinfo(true);
    vi.stubGlobal("fetch", fetch);

    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.submitRedirect).toBeTypeOf("function"), { timeout: 5_000 });
    expect(login.authorizationUrl).toBe(cliAuthorizationUrl(stateToken));
    expect(setup.spec).toHaveBeenCalledWith(process.platform, process.arch, ["--login", "--gemini-dir", home, "--disable-telemetry"]);
    expect(setup.spawn.mock.calls[0]![1].env).toMatchObject({
      GEMINI_HOME: home,
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      BROWSER: "/usr/bin/true",
    });
    expect(Object.keys(setup.spawn.mock.calls[0]![1].env).some(key => /^(?:GOOGLE_|GEMINI_API|ANTIGRAVITY_|PYTHON|NODE_OPTIONS|HTTP_PROXY)/.test(key))).toBe(false);

    const uniqueCode = `4/0valid-cli-code-${Date.now()}`;
    const pasted = `https://antigravity.google/oauth-callback?state=${encodeURIComponent(stateToken)}&code=${encodeURIComponent(uniqueCode)}&scope=email&extra=ignored`;
    await login.submitRedirect!(pasted);
    expect(login.submitRedirect).toBeUndefined();
    await vi.waitFor(() => expect(login.outcome).toBe("success"), { timeout: 5_000 });

    expect(await readFile(join(home, "received-stdin.txt"), "utf8")).toBe(
      `https://antigravity.google/oauth-callback?state=${encodeURIComponent(stateToken)}&code=${encodeURIComponent(uniqueCode)}`,
    );
    expect(setup.close).toHaveBeenCalledOnce();
    expect(children[0]!.exitCode).toBe(0);
    // CLI token file is cleaned up after conversion to canonical acp_token.json.
    await expect(access(join(home, ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE))).rejects.toMatchObject({ code: "ENOENT" });
    const canonical = JSON.parse(await readFile(join(home, "antigravity-acp", "acp_token.json"), "utf8"));
    expect(canonical).toEqual(CONSUMER_CREDENTIAL);

    // Cached verification avoids redundant network calls while the browser session is open.
    const verified = await verifyAntigravityCredential(home);
    expect(verified.accountEmail).toBe("person@example.test");
    expect(JSON.parse(verified.credential)).toEqual(CONSUMER_CREDENTIAL);
    expect(fetch).toHaveBeenCalledTimes(1);

    await login.abort();
  }, 15_000);

  it("also accepts a raw pasted authorization code on stdin", async () => {
    const stateToken = `rawcode_state_${Date.now()}`;
    const home = await fixture("success", stateToken);
    vi.stubGlobal("fetch", googleUserinfo(true));

    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.submitRedirect).toBeTypeOf("function"), { timeout: 5_000 });
    const rawCode = `4/0raw-pasted-code-${Date.now()}`;
    await login.submitRedirect!(rawCode);
    await vi.waitFor(() => expect(login.outcome).toBe("success"), { timeout: 5_000 });
    expect(await readFile(join(home, "received-stdin.txt"), "utf8")).toBe(rawCode);
    await login.abort();
  }, 15_000);

  it("pre-creates antigravity-cli with 0700 so agy's 0755 os.MkdirAll default cannot break token readback", async () => {
    const stateToken = `dirmode_state_${Date.now()}`;
    const home = await fixture("agy-0755-dir", stateToken);
    vi.stubGlobal("fetch", googleUserinfo(true));

    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.submitRedirect).toBeTypeOf("function"), { timeout: 5_000 });
    const rawCode = `4/0dirmode-code-${Date.now()}`;
    await login.submitRedirect!(rawCode);
    await vi.waitFor(() => expect(login.outcome).toBe("success"), { timeout: 5_000 });
    const canonical = JSON.parse(await readFile(join(home, "antigravity-acp", "acp_token.json"), "utf8"));
    expect(canonical).toEqual(CONSUMER_CREDENTIAL);
    await login.abort();
  }, 15_000);

  it.each(["error", "bad-url", "duplicate-url"])("rejects %s without leaking provider text or calling Google", async mode => {
    const home = await fixture(mode);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    await vi.waitFor(() => expect(setup.close).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(login.error).not.toContain("fixture");
    if (mode === "bad-url") expect(login.authorizationUrl).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await login.abort();
  });

  it("abort retires a waiting native flow cleanly", async () => {
    const home = await fixture("blocked");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.authorizationUrl).toBeDefined());
    await login.abort();
    expect(setup.close).toHaveBeenCalledOnce();
    expect(login.outcome).toBe("failure");
    expect(fetch).not.toHaveBeenCalled();
    expect(children[0]!.exitCode).toBe(0);
  });

  it("abort waits for SIGKILL retirement of a login and inherited descendant that ignore EOF and SIGTERM", async () => {
    const home = await fixture("stubborn");
    vi.stubGlobal("fetch", vi.fn());
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.authorizationUrl).toBeDefined());
    const descendant = (await readFile(join(home, "descendant.pid"), "utf8")).trim();
    await login.abort();
    expect(children[0]!.signalCode).toBe("SIGKILL");
    expect(setup.close).toHaveBeenCalledOnce();
    let state = "";
    try { state = execFileSync("/bin/ps", ["-o", "stat=", "-p", descendant], { encoding: "utf8" }).trim(); } catch {}
    expect(state === "" || state.startsWith("Z")).toBe(true);
  });

  it("keeps abort, the command lease and the private home owned through uncertain retirement until the actual child exits", async () => {
    const home = await fixture("retained");
    vi.stubGlobal("fetch", vi.fn());
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.authorizationUrl).toBeDefined());
    const child = children[0]!;
    const realKill = process.kill.bind(process);
    let blockProof = true;
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (blockProof && pid === -child.pid! && signal === 0) throw Object.assign(new Error("controlled process-state uncertainty"), { code: "EACCES" });
      return realKill(pid, signal);
    });
    const stopped = login.abort();
    const releaseHome = vi.fn(() => rm(home, { recursive: true, force: true }));
    const cleaned = stopped.then(releaseHome);
    await vi.waitFor(() => expect(login.error).toContain("still stopping"), { timeout: 5_000 });
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(setup.close).not.toHaveBeenCalled();
    expect(releaseHome).not.toHaveBeenCalled();
    await expect(access(home)).resolves.toBeUndefined();
    blockProof = false;
    realKill(-child.pid!, "SIGKILL");
    await cleaned;
    expect(child.signalCode).toBe("SIGKILL");
    expect(setup.close).toHaveBeenCalledOnce();
    expect(releaseHome).toHaveBeenCalledOnce();
    await expect(access(home)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not accept an unverified Google account after native authentication", async () => {
    const home = await fixture("auto-complete");
    vi.stubGlobal("fetch", googleUserinfo(false));
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(setup.close).toHaveBeenCalledOnce();
    await login.abort();
  });

  it("falls back to id_token_email when userinfo throws TypeError", async () => {
    const stateToken = `fallback_state_${Date.now()}`;
    const home = await fixture("auto-complete", stateToken, "person@example.test");
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetch);
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.outcome).toBe("success"), { timeout: 5_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const verified = await verifyAntigravityCredential(home);
    expect(verified.accountEmail).toBe("person@example.test");
    await expect(access(join(home, ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE))).rejects.toMatchObject({ code: "ENOENT" });
    await login.abort();
  });

  it.each([
    ["missing", undefined],
    ["whitespace", "person name@example.test"],
    ["control char", "person\n@example.test"],
    ["too long", `${"a".repeat(310)}@example.test`],
  ])("rejects userinfo TypeError when id_token_email is %s", async (_label, email) => {
    const stateToken = `fallback_bad_${Date.now()}`;
    const home = await fixture("auto-complete", stateToken, email);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")));
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("login_incomplete");
    await login.abort();
  });

  it.each([
    ["HTTP error", () => new Response("upstream error", { status: 500 })],
    ["unverified account", () => Response.json({ email: "person@example.test", email_verified: false })],
  ])("does not fall back to id_token_email on %s", async (_label, respond) => {
    const stateToken = `fallback_reject_${Date.now()}`;
    const home = await fixture("auto-complete", stateToken, "person@example.test");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(respond()));
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("login_incomplete");
    await login.abort();
  });

  it("does not fall back to id_token_email when login is aborted during userinfo fetch", async () => {
    const stateToken = `fallback_abort_${Date.now()}`;
    const home = await fixture("auto-complete", stateToken, "person@example.test");
    let login!: ReturnType<typeof startAntigravityBrowserLogin>;
    vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(async () => {
      void login.abort();
      throw new TypeError("fetch failed");
    }));
    const onFailure = vi.fn();
    login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("aborted");
  });

  it("reports a missing server runtime plainly instead of an unfinished sign-in", async () => {
    const home = await fixture();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    setup.verify.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }));
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("runtime_unavailable");
    expect(login.error).toBe("This server does not have the current Google Antigravity runtime, so Google sign-in cannot start. Use a Google API key instead, or update Paperclip on this server.");
    expect(login.authorizationUrl).toBeUndefined();
    expect(setup.spawn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await login.abort();
  });

  it("reports a runtime that exits before showing a sign-in link as a failed start", async () => {
    const home = await fixture("exit-early");
    vi.stubGlobal("fetch", vi.fn());
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    await vi.waitFor(() => expect(setup.close).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(login.error).toBe("Google sign-in could not start on this server. Start sign-in again.");
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("start_failed");
    expect(login.authorizationUrl).toBeUndefined();
    await login.abort();
  });

  it("reports a resolver failure as an unavailable runtime", async () => {
    const home = await fixture();
    vi.stubGlobal("fetch", vi.fn());
    setup.spec.mockImplementationOnce(() => { throw new Error("Antigravity has no admitted complete runtime closure for fixture"); });
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("runtime_unavailable");
    expect(login.error).toContain("does not have the current Google Antigravity runtime");
    expect(login.error).not.toContain("Start sign-in again");
    await login.abort();
  });

  it("reports a failure after the runtime starts as an incomplete sign-in", async () => {
    const home = await fixture("error");
    vi.stubGlobal("fetch", vi.fn());
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("login_incomplete");
    expect(login.error).toBe("Google sign-in did not complete. Start sign-in again.");
    await login.abort();
  });

  it("reports a cancelled attempt as aborted", async () => {
    const home = await fixture("blocked");
    vi.stubGlobal("fetch", vi.fn());
    const onFailure = vi.fn();
    const login = startAntigravityBrowserLogin(home, { onFailure });
    await vi.waitFor(() => expect(login.authorizationUrl).toBeDefined());
    await login.abort();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(login.outcome).toBe("failure");
  });

  it("sanitizes both legacy client_secret credentials and consumer CLI credentials, and projects to CLI format", () => {
    expect(JSON.parse(sanitizeAntigravityCredential(JSON.stringify({ ...LEGACY_CREDENTIAL, endpoint: "https://example.invalid", access_token: "discard" })))).toEqual(LEGACY_CREDENTIAL);
    expect(sanitizeAntigravityCredential(JSON.stringify({ ...LEGACY_CREDENTIAL, scopes: [...LEGACY_CREDENTIAL.scopes].reverse() }))).toBe(sanitizeAntigravityCredential(JSON.stringify(LEGACY_CREDENTIAL)));
    expect(JSON.parse(sanitizeAntigravityCredential(JSON.stringify({ ...CONSUMER_CREDENTIAL, extra: "drop" })))).toEqual(CONSUMER_CREDENTIAL);
    expect(() => sanitizeAntigravityCredential(JSON.stringify({ ...LEGACY_CREDENTIAL, client_secret: undefined }))).toThrow("Invalid Antigravity credential");
    expect(() => sanitizeAntigravityCredential(JSON.stringify({ ...LEGACY_CREDENTIAL, token_uri: "https://example.invalid/token" }))).toThrow("Invalid Antigravity credential");
    expect(() => sanitizeAntigravityCredential(JSON.stringify({ ...LEGACY_CREDENTIAL, client_id: "another-client" }))).toThrow("Invalid Antigravity credential");
    expect(() => sanitizeAntigravityCredential(JSON.stringify({ ...LEGACY_CREDENTIAL, scopes: ["openid"] }))).toThrow("Invalid Antigravity credential");

    const projected = JSON.parse(antigravityCliStoredTokenFromCanonical(JSON.stringify(LEGACY_CREDENTIAL)));
    expect(projected).toEqual({
      token: {
        access_token: "expired",
        token_type: "Bearer",
        refresh_token: LEGACY_CREDENTIAL.refresh_token,
        expiry: "2000-01-01T00:00:00Z",
      },
      auth_method: "consumer",
    });

    const converted = canonicalAntigravityCredentialFromCliToken(JSON.stringify(CLI_TOKEN_DOC));
    expect(JSON.parse(converted.credential)).toEqual(CONSUMER_CREDENTIAL);
    expect(converted.accessToken).toBe("fixture-cli-access-token");

    const merged = canonicalAntigravityCredentialFromCliToken(JSON.stringify(CLI_TOKEN_DOC), JSON.stringify(LEGACY_CREDENTIAL));
    expect(JSON.parse(merged.credential)).toEqual({ ...LEGACY_CREDENTIAL, refresh_token: "fixture-cli-refresh-token" });
  });

  it("validates Google PKCE authorization URLs for both antigravity.google callback and loopback redirects", () => {
    expect(validateAntigravityAuthorizationUrl(cliAuthorizationUrl())).toBe(cliAuthorizationUrl());
    expect(validateAntigravityAuthorizationUrl(loopbackAuthorizationUrl())).toBe(loopbackAuthorizationUrl());
    for (const url of [
      cliAuthorizationUrl().replace("accounts.google.com", "example.invalid"),
      cliAuthorizationUrl().replace("S256", "plain"),
      cliAuthorizationUrl().replace("antigravity.google", "evil.example"),
      loopbackAuthorizationUrl().replace("127.0.0.1", "localhost"),
      cliAuthorizationUrl() + "&state=duplicate",
    ]) {
      expect(() => validateAntigravityAuthorizationUrl(url)).toThrow();
    }
  });

  it("rejects bad callback pastes without burning the attempt, and rejects reused codes, second submissions, and 5th bad paste", async () => {
    const state1 = `badpaste_state_1_${Date.now()}`;
    const home = await fixture("success", state1);
    vi.stubGlobal("fetch", googleUserinfo(true));
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.submitRedirect).toBeTypeOf("function"), { timeout: 5_000 });
    const redirectUri = "https://antigravity.google/oauth-callback";

    const firstFourBad = [
      `${redirectUri}?state=wrong_state_canary_999&code=secret-code-canary`,
      `https://evil.example/oauth-callback?state=${state1}&code=secret-code-canary`,
      `http://antigravity.google/oauth-callback?state=${state1}&code=secret-code-canary`,
      `${redirectUri}/extra?state=${state1}&code=secret-code-canary`,
    ];
    for (const bad of firstFourBad) {
      const err = await login.submitRedirect!(bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      if (!(err instanceof Error)) throw new Error("Expected redirect rejection");
      expect(err.message).not.toContain(state1);
      expect(err.message).not.toContain("secret-code-canary");
      expect(err.message).not.toContain("wrong_state_canary");
      expect(login.submitRedirect).toBeTypeOf("function");
    }
    await expect(access(join(home, "received-stdin.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    const usedCode = `4/0single-use-code-${Date.now()}`;
    const submitRef = login.submitRedirect!;
    await submitRef(`${redirectUri}?state=${state1}&code=${usedCode}`);
    await expect(submitRef(`${redirectUri}?state=${state1}&code=another-code`)).rejects.toThrow("can no longer accept");
    await vi.waitFor(() => expect(login.outcome).toBe("success"), { timeout: 5_000 });
    await login.abort();

    // Fresh attempt: check remaining invalid shapes + reused code + 5-attempt cap.
    const state2 = `badpaste_state_2_${Date.now()}`;
    const home2 = await fixture("success", state2);
    vi.stubGlobal("fetch", googleUserinfo(true));
    const login2 = startAntigravityBrowserLogin(home2);
    await vi.waitFor(() => expect(login2.submitRedirect).toBeTypeOf("function"), { timeout: 5_000 });
    for (const bad of [
      `${redirectUri}?error=access_denied&error_description=do-not-echo-canary&state=${state2}`,
      `${redirectUri}?state=${state2}&code=${usedCode}`,
      `${redirectUri}?state=${state2}&state=${state2}&code=unique-1`,
      `https://user:pass@antigravity.google/oauth-callback?state=${state2}&code=unique-2`,
    ]) {
      const err = await login2.submitRedirect!(bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      if (!(err instanceof Error)) throw new Error("Expected redirect rejection");
      expect(err.message).not.toContain("do-not-echo-canary");
      expect(err.message).not.toContain(usedCode);
      expect(err.message).not.toContain(state2);
    }
    await expect(login2.submitRedirect!(`${redirectUri}?state=${state2}&code=${"c".repeat(2049)}`)).rejects.toThrow("Too many invalid");
    expect(login2.submitRedirect).toBeUndefined();
    await vi.waitFor(() => expect(login2.outcome).toBe("failure"), { timeout: 5_000 });
    await expect(access(join(home2, "received-stdin.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await login2.abort();
  });

  it("fails cleanly without leaking provider error output when token exchange exits non-zero", async () => {
    const state = `exchange_fail_${Date.now()}`;
    const home = await fixture("exchange-fail", state);
    vi.stubGlobal("fetch", vi.fn());
    const login = startAntigravityBrowserLogin(home);
    await vi.waitFor(() => expect(login.submitRedirect).toBeTypeOf("function"), { timeout: 5_000 });
    await login.submitRedirect!(`4/0exchange-fail-code-${Date.now()}`);
    await vi.waitFor(() => expect(login.outcome).toBe("failure"), { timeout: 5_000 });
    expect(login.error).not.toContain("sensitive-fixture-body");
    await login.abort();
  });

  it("carries a rotated CLI refresh token into the agy fallback instead of overwriting it with stale acp_token.json", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-carry-rotated-")));
    roots.push(home);
    await mkdir(join(home, "antigravity-acp"), { mode: 0o700 });
    await mkdir(join(home, ANTIGRAVITY_CLI_TOKEN_DIR), { mode: 0o700 });
    const token = join(home, "antigravity-acp", "acp_token.json");
    const cliToken = join(home, ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE);
    // Stale canonical credential still holds the old refresh token, while a leftover CLI file holds a newer rotated one with an expired access token.
    await writeFile(token, JSON.stringify({ ...CONSUMER_CREDENTIAL, refresh_token: "stale-old-refresh" }), { mode: 0o600 });
    await writeFile(cliToken, JSON.stringify({
      token: { access_token: "expired", token_type: "Bearer", refresh_token: "newer-rotated-refresh", expiry: "2000-01-01T00:00:00Z" },
      auth_method: "consumer",
    }), { mode: 0o600 });

    const peer = join(home, "carry-peer.cjs");
    await writeFile(peer, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} } } }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    const cliPath = path.join(home, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_DIR)}, ${JSON.stringify(ANTIGRAVITY_CLI_TOKEN_FILE)});
    const staged = JSON.parse(fs.readFileSync(cliPath, 'utf8'));
    // Must receive the newer rotated refresh token, never the stale canonical token.
    if (staged.token.refresh_token !== 'newer-rotated-refresh') process.exit(3);
    fs.writeFileSync(cliPath, JSON.stringify({
      token: { access_token: 'fresh-access-after-carry', token_type: 'Bearer', refresh_token: 'newer-rotated-refresh', expiry: '2099-01-01T00:00:00Z' },
      auth_method: 'consumer',
    }), { mode: 0o600 });
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-carry' } }) + '\\n');
  }
});
`);
    setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
    setup.spawn.mockImplementation((_args, options) => {
      const child = spawn(process.execPath, [peer, home], { ...options, detached: true });
      children.push(child);
      return child;
    });
    vi.stubGlobal("fetch", googleUserinfo(true, "fresh-access-after-carry"));

    const verified = await verifyAntigravityCredential(home);
    expect(verified.accountEmail).toBe("person@example.test");
    expect(JSON.parse(verified.credential).refresh_token).toBe("newer-rotated-refresh");
    expect(JSON.parse(await readFile(token, "utf8")).refresh_token).toBe("newer-rotated-refresh");
  });

  it("retains consumer refresh process ownership and prevents overlapping verifications until shutdown is confirmed", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-retain-refresh-")));
    roots.push(home);
    await mkdir(join(home, "antigravity-acp"), { mode: 0o700 });
    await writeFile(join(home, "antigravity-acp", "acp_token.json"), JSON.stringify(CONSUMER_CREDENTIAL), { mode: 0o600 });

    const peer = join(home, "stubborn-refresh-peer.cjs");
    await writeFile(peer, `
const readline = require('node:readline');
process.on('SIGTERM', () => {});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} } } }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-stubborn' } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
    setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
    setup.spawn.mockImplementation((_args, options) => {
      const child = spawn(process.execPath, [peer, home], { ...options, detached: true });
      children.push(child);
      return child;
    });
    vi.stubGlobal("fetch", googleUserinfo(true));

    const realKill = process.kill.bind(process);
    let blockProof = true;
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      const child = children[0];
      if (blockProof && child?.pid && pid === -child.pid && signal === 0) {
        throw Object.assign(new Error("controlled process-state uncertainty"), { code: "EACCES" });
      }
      return realKill(pid, signal);
    });
    try {
      await expect(verifyAntigravityCredential(home)).rejects.toThrow();
      expect(setup.spawn).toHaveBeenCalledTimes(1);
      // Command lease MUST stay open while child retirement is unconfirmed.
      expect(setup.close).not.toHaveBeenCalled();

      // An overlapping retry must wait on retained cleanup rather than spawning a second CLI.
      const retryAbort = new AbortController();
      setTimeout(() => retryAbort.abort(new Error("retry-aborted")), 150);
      await expect(verifyAntigravityCredential(home, { signal: retryAbort.signal })).rejects.toThrow("retry-aborted");
      expect(setup.spawn).toHaveBeenCalledTimes(1);

      // Once retirement can be confirmed, retained cleanup finishes and closes the lease.
      blockProof = false;
      realKill(-children[0]!.pid!, "SIGKILL");
      await vi.waitFor(() => expect(setup.close).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    } finally {
      blockProof = false;
      if (children[0]?.pid) {
        try { realKill(-children[0].pid, "SIGKILL"); } catch {}
      }
      killSpy.mockRestore();
    }
  }, 15_000);
});
