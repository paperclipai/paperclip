import { access, chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { antigravityAccountDigest, antigravityCredentialTurn, antigravitySwarmChannel, bindAntigravityCredentialTurn, bindAntigravityTransportRetirement, prepareAntigravityRunnerCredentials } from "./antigravity-runner-credentials.js";
import { sanitizeAntigravityCredential } from "../../vendor/paperclip-runner/index.js";
import { completeManagedNativeCredentialTurn } from "./managed-native-credentials.js";
import type { NativeSession, createRunnerdCodexTransport } from "../../vendor/paperclip-runner/index.js";
import { bindRetainedGoogleCredentialHome, reconcileRetainedGoogleCleanup } from "../retained-google-credential-cleanup.js";
import { AntigravityConnectionConfigurationError, antigravityConnectionRefusal } from "./antigravity-connection-policy.js";
import { NATIVE_PROVIDER_STARTUP_REJECTED, nativeSessionFailureDisposition, nativeSessionFailureSourceCode } from "./native-session-executor.js";

const copyFault = vi.hoisted(() => ({ phase: "", destination: "", source: "", collisionPath: "", failedRemoval: "", removals: [] as string[], hits: 0 }));
const release = vi.hoisted(() => ({ pending: true }));
vi.mock("./antigravity-release.js", async importOriginal => ({
  ...await importOriginal<typeof import("./antigravity-release.js")>(),
  antigravityReleasePending: () => release.pending,
}));
vi.mock("./runner-api-files.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./runner-api-files.js")>();
  return { ...actual, openRunnerWorkspaceFile: async (...args: Parameters<typeof actual.openRunnerWorkspaceFile>) => {
    const path = args[0];
    if (copyFault.phase === "stage-create" && copyFault.hits === 0 && path.includes("/.acp_token.copyback-") && (args[1] & constants.O_EXCL)) {
      copyFault.hits++; copyFault.collisionPath = path;
      await writeFile(path, "fixture-unowned-stage", { mode: 0o600, flag: "wx" });
    }
    const handle = await actual.openRunnerWorkspaceFile(...args);
    const staged = path.includes("/.acp_token.copyback-");
    const writable = staged || path === copyFault.destination;
    return new Proxy(handle, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return async (...callArgs: unknown[]) => {
        if (writable && copyFault.hits === 0 && copyFault.phase === "partial-write" && key === "write") {
          copyFault.hits++;
          await Reflect.apply(value, target, [callArgs[0], callArgs[1], Math.floor(Number(callArgs[2]) / 2), callArgs[3]]);
          throw new Error("fixture partial-write");
        }
        if (staged && copyFault.hits === 0 && copyFault.phase === "stage-stat" && key === "stat") {
          copyFault.hits++; throw new Error("fixture stage-stat");
        }
        if (writable && copyFault.hits === 0 && copyFault.phase === "stage-sync" && key === "sync") {
          copyFault.hits++; throw new Error("fixture stage-sync");
        }
        if (writable && copyFault.hits === 0 && copyFault.phase === "stage-close" && key === "close") {
          copyFault.hits++; await Reflect.apply(value, target, callArgs); throw new Error("fixture stage-close");
        }
        if (path === copyFault.destination.slice(0, copyFault.destination.lastIndexOf("/"))
          && copyFault.hits === 0 && copyFault.phase === "directory-sync" && key === "sync") {
          copyFault.hits++; throw new Error("fixture directory-sync");
        }
        if (path === copyFault.destination && copyFault.hits === 0 && copyFault.phase === "confirmation-change" && key === "sync") {
          copyFault.hits++; await writeFile(copyFault.destination, credential("fixture-concurrent"), { mode: 0o600 });
        }
        if (staged && copyFault.hits === 0 && copyFault.phase === "generation-change" && key === "sync") {
          copyFault.hits++; await writeFile(copyFault.destination, credential("fixture-concurrent"), { mode: 0o600 });
        }
        return Reflect.apply(value, target, callArgs);
      };
    } });
  } };
});
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: async (...args: Parameters<typeof actual.rename>) => {
    if (String(args[1]) === copyFault.destination && copyFault.hits === 0 && copyFault.phase.startsWith("rename-")) {
      copyFault.hits++;
      if (copyFault.phase === "rename-after") await actual.rename(...args);
      throw new Error("fixture " + copyFault.phase);
    }
    return actual.rename(...args);
  }, rm: async (...args: Parameters<typeof actual.rm>) => {
    const path = String(args[0]);
    if (path.includes("/.acp_token.copyback-")) copyFault.removals.push(path);
    if (copyFault.hits === 0 && ((copyFault.phase === "stage-remove" && path.includes("/.acp_token.copyback-"))
      || (copyFault.phase === "runtime-remove" && path === copyFault.source))) {
      copyFault.hits++; copyFault.failedRemoval = path;
      throw new Error("fixture " + copyFault.phase);
    }
    return actual.rm(...args);
  } };
});

const roots: string[] = [];
const credential = (token: string) => JSON.stringify({
  client_id: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com", client_secret: "fixture-client-secret",
  refresh_token: token, token_uri: "https://oauth2.googleapis.com/token", scopes: ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/aicode"],
});
async function home() { const root = await realpath(await mkdtemp(join(tmpdir(), "antigravity-controller-test-"))); roots.push(root); await mkdir(join(root, "antigravity-acp"), { mode: 0o700 }); return root; }
beforeEach(async () => { release.pending = true; vi.stubEnv("PAPERCLIP_HOME", await home()); });
afterEach(async () => { copyFault.phase = ""; copyFault.destination = ""; copyFault.source = ""; copyFault.collisionPath = ""; copyFault.failedRemoval = ""; copyFault.removals = []; copyFault.hits = 0; vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe("Antigravity managed Runner credentials", () => {
  it("requires a selected managed account and never borrows the ambient Google home or inline secret", async () => {
    const ambient = await home();
    await writeFile(join(ambient, "antigravity-acp", "acp_token.json"), credential("fixture-ambient"), { mode: 0o600 });
    vi.stubEnv("GEMINI_HOME", ambient);
    vi.stubEnv("GEMINI_API_KEY", "fixture-ambient-key");
    await expect(prepareAntigravityRunnerCredentials({ remote: false, environment: { GEMINI_HOME: ambient, PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: credential("fixture-spoofed") } })).rejects.toThrow("selected managed Google account");
  });
  it("uses the explicit API key while removing all subscription home and payload inputs", async () => {
    expect(await prepareAntigravityRunnerCredentials({ remote: true, environment: {
      GEMINI_API_KEY: "fixture-selected", GEMINI_MODEL: "ambient-model", GOOGLE_API_KEY: "other", GOOGLE_GEMINI_BASE_URL: "https://ambient.invalid",
      GEMINI_HOME: "/ambient", GOOGLE_APPLICATION_CREDENTIALS: "/ambient.json",
      GOOGLE_CLOUD_ACCESS_TOKEN: "ambient", PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: "spoofed",
    } })).toEqual({ home: null, environment: { GEMINI_API_KEY: "fixture-selected" } });
  });
  it("binds the deployment's swarm channel and only a digest of the connection account to the credential", async () => {
    const managedHome = await home();
    await writeFile(join(managedHome, "antigravity-acp", "acp_token.json"), credential("fixture-selected"), { mode: 0o600 });
    const previous = process.env.PAPERCLIP_ANTIGRAVITY_SWARM_CHANNEL;
    process.env.PAPERCLIP_ANTIGRAVITY_SWARM_CHANNEL = "stable";
    try {
      const { environment } = await prepareAntigravityRunnerCredentials({ remote: false, managedHome, environment: {}, accountEmail: "Owner@Example.test" });
      const secret = environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!;
      expect(JSON.parse(secret).paperclip).toEqual({ swarmChannel: "stable", accountSha256: antigravityAccountDigest("owner@example.test") });
      expect(secret).not.toMatch(/example\.test/i);
      // Pinned: the Runner's antigravityAccountDigest pins the same value for the CLI's sign-in.
      expect(antigravityAccountDigest("OWNER@example.test")).toBe("0fde1d32467703827f511884b66298187e2944f4bfe260303f893a0af908f81e");
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_ANTIGRAVITY_SWARM_CHANNEL; else process.env.PAPERCLIP_ANTIGRAVITY_SWARM_CHANNEL = previous;
    }
    expect(antigravitySwarmChannel({})).toBe("provider_default");
    expect(antigravitySwarmChannel({ PAPERCLIP_ANTIGRAVITY_SWARM_CHANNEL: "daily" })).toBe("provider_default");
  });
  it("projects only the selected private token, refuses remote sign-in while pending, and accepts remote sign-in once released", async () => {
    const managedHome = await home();
    await writeFile(join(managedHome, "antigravity-acp", "acp_token.json"), credential("fixture-selected"), { mode: 0o600 });
    const projected = await prepareAntigravityRunnerCredentials({ remote: false, managedHome, environment: { GEMINI_HOME: "/untrusted" } });
    expect(projected).toMatchObject({ home: managedHome, credential: credential("fixture-selected") });
    expect(Object.keys(projected.environment)).toEqual(["PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET"]);
    // The selected token, plus the swarm route's run facts, which the Runner's sanitizer drops before any write.
    expect(JSON.parse(projected.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!)).toEqual({
      ...JSON.parse(credential("fixture-selected")), paperclip: { swarmChannel: "provider_default" } });
    expect(sanitizeAntigravityCredential(projected.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!)).toBe(credential("fixture-selected"));
    // While pending, remote sign-in is refused permanently by name; local warm sessions are admitted.
    const refusal = await prepareAntigravityRunnerCredentials({ managedHome, remote: true, environment: {} }).catch(error => error);
    // Configuration save and Test refuse this first; a run that still
    // reaches it stops permanently by name instead of offering a Retry.
    expect(refusal).toBeInstanceOf(AntigravityConnectionConfigurationError);
    expect(refusal).toMatchObject({ code: "antigravity_remote_sign_in_unsupported" });
    expect(refusal.message).toMatch(/Google API key/);
    const failure = nativeSessionFailureSourceCode(refusal);
    expect(failure).toBe(NATIVE_PROVIDER_STARTUP_REJECTED);
    expect(nativeSessionFailureDisposition(1, new Date(), failure)).toMatchObject({ phase: "terminal_failure", failureCode: NATIVE_PROVIDER_STARTUP_REJECTED });
    await expect(prepareAntigravityRunnerCredentials({ managedHome, remote: false, lifecycleMode: "warm", environment: {} }))
      .resolves.toMatchObject({ home: managedHome, credential: credential("fixture-selected") });
    await expect(prepareAntigravityRunnerCredentials({ managedHome, remote: false, lifecycleMode: "warm", environment: { GEMINI_API_KEY: "fixture-selected" } }))
      .resolves.toMatchObject({ home: null, environment: { GEMINI_API_KEY: "fixture-selected" } });
    // Once released, remote sign-in delivers the pure sanitized credential and strips GOOGLE_*/GEMINI_* overrides, including in warm mode.
    release.pending = false;
    const remoteProjected = await prepareAntigravityRunnerCredentials({
      remote: true,
      managedHome,
      accountEmail: "Owner@Example.test",
      environment: { GEMINI_HOME: "/untrusted", GOOGLE_CLOUD_PROJECT: "untrusted", GEMINI_MODEL: "untrusted", KEEP: "ok" },
    });
    expect(remoteProjected).toEqual({
      home: managedHome,
      credential: credential("fixture-selected"),
      environment: { KEEP: "ok", PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: credential("fixture-selected") },
    });
    await expect(prepareAntigravityRunnerCredentials({
      remote: true, managedHome, lifecycleMode: "warm", environment: {},
    })).resolves.toEqual({
      home: managedHome,
      credential: credential("fixture-selected"),
      environment: { PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: credential("fixture-selected") },
    });
  });

  it("embeds usePaidCredits=false in local and remote credential facts when disabled in antigravity-acp/settings.json", async () => {
    const managedHome = await home();
    await writeFile(join(managedHome, "antigravity-acp", "acp_token.json"), credential("fixture-selected"), { mode: 0o600 });
    await writeFile(join(managedHome, "antigravity-acp", "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" }, usePaidCredits: false }), { mode: 0o600 });
    const localProjected = await prepareAntigravityRunnerCredentials({ remote: false, managedHome, environment: {} });
    expect(JSON.parse(localProjected.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!)).toEqual({
      ...JSON.parse(credential("fixture-selected")),
      paperclip: { swarmChannel: "provider_default", usePaidCredits: false },
    });
    expect(sanitizeAntigravityCredential(localProjected.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!)).toBe(credential("fixture-selected"));
    release.pending = false;
    const remoteProjected = await prepareAntigravityRunnerCredentials({ remote: true, managedHome, environment: {} });
    expect(JSON.parse(remoteProjected.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!)).toEqual({
      ...JSON.parse(credential("fixture-selected")),
      paperclip: { usePaidCredits: false },
    });
    expect(sanitizeAntigravityCredential(remoteProjected.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET!)).toBe(credential("fixture-selected"));
  });
  it("names the connection choices each target supports in both release states", () => {
    expect(antigravityConnectionRefusal({ apiKey: true, remote: true, releasePending: false })).toBeNull();
    // Warm and per-turn are both accepted for API key and Google sign-in once released.
    for (const apiKey of [true, false]) {
      for (const remote of [false, true]) {
        expect(antigravityConnectionRefusal({ apiKey, remote, lifecycleMode: "warm", releasePending: false })).toBeNull();
        expect(antigravityConnectionRefusal({ apiKey, remote, lifecycleMode: "per_turn", releasePending: false })).toBeNull();
      }
    }
    expect(antigravityConnectionRefusal({ apiKey: false, remote: false, releasePending: false })).toBeNull();
    // Once released, Google sign-in is accepted on remote targets too.
    expect(antigravityConnectionRefusal({ apiKey: false, remote: true, releasePending: false })).toBeNull();
    expect(antigravityConnectionRefusal({ apiKey: true, remote: true, releasePending: true })?.code).toBe("antigravity_remote_unavailable");
    expect(antigravityConnectionRefusal({ apiKey: false, remote: false, releasePending: true })).toBeNull();
    // While pending, an operator's cloud grant admits an API key in a cloud environment (warm or per-turn), never Google sign-in.
    expect(antigravityConnectionRefusal({ apiKey: true, remote: true, releasePending: true, remoteCandidateAdmitted: true })).toBeNull();
    expect(antigravityConnectionRefusal({ apiKey: true, remote: true, lifecycleMode: "warm", releasePending: true, remoteCandidateAdmitted: true })).toBeNull();
    expect(antigravityConnectionRefusal({ apiKey: false, remote: true, releasePending: true, remoteCandidateAdmitted: true })?.code)
      .toBe("antigravity_remote_sign_in_unsupported");
    expect(antigravityConnectionRefusal({ apiKey: true, remote: true, releasePending: true, remoteCandidateAdmitted: false })?.code)
      .toBe("antigravity_remote_unavailable");
  });
  it("exports rotated refreshes and scrubs remote credentials via a remote runtimeStore after session retirement", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o600 });
    const order: string[] = [];
    const close = vi.fn(async () => { order.push("close"); });
    const runtimeStore = {
      read: vi.fn(async () => { order.push("read"); return credential("fixture-remote-refreshed"); }),
      remove: vi.fn(async () => { order.push("remove"); }),
    };
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession,
      { managedHome, runtimeHome, credential: credential("fixture-original"), runtimeStore });
    await completeManagedNativeCredentialTurn(session);
    expect(order).toEqual(["close", "read", "remove"]);
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-remote-refreshed"));
    await session.close({ reason: "completed" });
    expect(close).toHaveBeenCalledOnce();
    expect(runtimeStore.read).toHaveBeenCalledOnce();
    expect(runtimeStore.remove).toHaveBeenCalledOnce();
  });
  it.each(["symlink", "public", "invalid"])("rejects a %s selected token without using a fallback", async kind => {
    const managedHome = await home(), token = join(managedHome, "antigravity-acp", "acp_token.json");
    const other = join(managedHome, "other.json");
    await writeFile(other, credential("fixture-other"), { mode: 0o600 });
    if (kind === "symlink") await symlink(other, token);
    else await writeFile(token, kind === "invalid" ? "{}" : credential("fixture-selected"), { mode: kind === "public" ? 0o644 : 0o600 });
    await expect(prepareAntigravityRunnerCredentials({ remote: false, managedHome, environment: {} })).rejects.toThrow("selected Google Antigravity account is unavailable");
  });
  it.each(["acp_token.json", "auth-refresh.json"])("preserves %s refreshes, then scrubs runtime credentials only after provider close", async source => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json"), runtime = join(runtimeHome, "antigravity-acp");
    await writeFile(destination, credential("fixture-original"), { mode: 0o600 });
    for (const name of [source, "auth-refresh.json.tmp"]) await writeFile(join(runtime, name), credential("fixture-refreshed"), { mode: 0o600 });
    const close = vi.fn(async () => { expect(await readFile(join(runtime, source), "utf8")).toBe(credential("fixture-refreshed")); });
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession,
      { managedHome, runtimeHome, credential: credential("fixture-original") });
    await completeManagedNativeCredentialTurn(session);
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-refreshed"));
    expect((await stat(destination)).mode & 0o777).toBe(0o600);
    expect(close).toHaveBeenCalledOnce();
    await expect(access(join(runtime, source))).rejects.toMatchObject({ code: "ENOENT" });
    await session.close({ reason: "completed" });
    expect(close).toHaveBeenCalledOnce();
    for (const name of ["acp_token.json", "auth-refresh.json", "auth-refresh.json.tmp"]) await expect(access(join(runtime, name))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("keeps a newer invocation destination and fails closed on an invalid runtime token", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json"), source = join(runtimeHome, "antigravity-acp", "acp_token.json");
    await writeFile(destination, credential("fixture-concurrent"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    const turn = antigravityCredentialTurn({ managedHome, runtimeHome, credential: credential("fixture-original") });
    await expect(turn.copyBack()).rejects.toThrow("destination changed");
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-concurrent"));
    await chmod(source, 0o644);
    await expect(turn.copyBack()).rejects.toThrow("handoff is invalid");
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-concurrent"));
  });
  it("can confirm a completed identical copy after losing its prior completion", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-refreshed"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    await antigravityCredentialTurn({ managedHome, runtimeHome, credential: credential("fixture-original") }).copyBack();
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-refreshed"));
  });
  it("retains a rotated refresh after failed copy-back and retries the retired owner before scrubbing", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o644 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    const close = vi.fn(async () => {});
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession,
      { managedHome, runtimeHome, credential: credential("fixture-original") });
    await expect(completeManagedNativeCredentialTurn(session)).rejects.toThrow("destination is invalid");
    expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
    await chmod(destination, 0o600);
    await session.close({ reason: "retry credential handoff" });
    expect(close).toHaveBeenCalledOnce();
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-refreshed"));
    await expect(access(source)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("retries a failed final Google save through the retained account cleanup", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const scope = { companyId: "company", accountKey: managedHome };
    const release = bindRetainedGoogleCredentialHome(managedHome, scope);
    const persist = vi.fn().mockRejectedValueOnce(new Error("save failed")).mockResolvedValue(undefined);
    const runtimeStore = { read: vi.fn(), remove: vi.fn() };
    const close = vi.fn(async () => {});
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession, {
      managedHome, runtimeHome, credential: credential("fixture-original"), runtimeStore,
      saveRotation: async () => { await reconcileRetainedGoogleCleanup(scope); await persist(); },
    });
    try {
      await expect(session.close({ reason: "final save" })).rejects.toThrow("save failed");
      expect(runtimeStore.remove).not.toHaveBeenCalled();
    } finally { release(); }
    const retry = () => session.close({ reason: "retry final save" });
    await Promise.all([retry(), retry()]);
    await reconcileRetainedGoogleCleanup(scope);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(runtimeStore.remove).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
  it("settles the retained runtime refresh before reusing its original home", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const release = bindRetainedGoogleCredentialHome(managedHome, { companyId: "company", accountKey: managedHome });
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o644 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    const close = vi.fn(async () => {});
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession,
      { managedHome, runtimeHome, credential: credential("fixture-original") });
    try {
      await expect(completeManagedNativeCredentialTurn(session)).rejects.toThrow("destination is invalid");
      await expect(prepareAntigravityRunnerCredentials({ managedHome, remote: false, environment: {} }))
        .rejects.toMatchObject({ details: { code: "ai_credential_cleanup_pending" } });
      expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
      await chmod(destination, 0o600);
      expect((await prepareAntigravityRunnerCredentials({ managedHome, remote: false, environment: {} })).credential)
        .toBe(credential("fixture-refreshed"));
      expect(close).toHaveBeenCalledOnce();
      await expect(access(source)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { release(); }
  });
  it.each(["turn completion", "direct close"])("retries original process proof after rejected %s before reusing the original home, without clearing session failure", async origin => {
    const managedHome = await home(), runtimeHome = await home();
    const release = bindRetainedGoogleCredentialHome(managedHome, { companyId: "company-retirement", accountKey: managedHome });
    const destination = join(managedHome, "antigravity-acp", "acp_token.json"), source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    const terminal = Object.assign(new Error("fixture native session durable suspension failed"), { code: "native_session_close_unrecoverable" });
    const close = vi.fn(async () => { throw terminal; });
    let physicallyRetired = false;
    let releaseProof!: () => void;
    const proofGate = new Promise<void>(resolve => { releaseProof = resolve; });
    const proof = vi.fn(async () => {
      if (!physicallyRetired) throw new Error("fixture original process still alive");
      await proofGate;
    });
    const transport = bindAntigravityTransportRetirement({ transport: { close }, retireProbeResources: proof } as unknown as ReturnType<typeof createRunnerdCodexTransport>);
    const session = bindAntigravityCredentialTurn({ close: () => transport.close() } as unknown as NativeSession,
      { managedHome, runtimeHome, credential: credential("fixture-original") });
    try {
      await expect(origin === "turn completion" ? completeManagedNativeCredentialTurn(session) : session.close({ reason: "direct close" })).rejects.toBe(terminal);
      await expect(prepareAntigravityRunnerCredentials({ managedHome, remote: false, environment: {} }))
        .rejects.toMatchObject({ details: { code: "ai_credential_cleanup_pending" } });
      expect(proof).toHaveBeenCalledOnce();
      expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
      expect(await readFile(destination, "utf8")).toBe(credential("fixture-original"));
      physicallyRetired = true;
      const first = prepareAntigravityRunnerCredentials({ managedHome, remote: false, environment: {} });
      const second = prepareAntigravityRunnerCredentials({ managedHome, remote: false, environment: {} });
      let admitted = false;
      const preparing = Promise.all([first, second]).then(result => { admitted = true; return result; });
      await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(2));
      expect(admitted).toBe(false);
      expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
      releaseProof();
      const next = await preparing;
      expect(next.every(value => value.credential === credential("fixture-refreshed"))).toBe(true);
      expect(proof).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
      await expect(access(source)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(session.close({ reason: "original session remains quarantined" })).rejects.toBe(terminal);
      expect(close).toHaveBeenCalledOnce();
    } finally { releaseProof(); release(); }
  });
  it.each(["partial-write", "stage-stat", "stage-sync", "stage-close", "rename-before", "rename-after", "directory-sync", "stage-remove", "runtime-remove"])(
    "retains an intact token and retries the retired owner after %s", async phase => {
      const managedHome = await home(), runtimeHome = await home();
      const directory = join(managedHome, "antigravity-acp"), destination = join(directory, "acp_token.json");
      const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
      const original = credential("fixture-original"), refreshed = credential("fixture-refreshed");
      await writeFile(destination, original, { mode: 0o600 });
      await writeFile(source, refreshed, { mode: 0o600 });
      const close = vi.fn(async () => {});
      const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession, { managedHome, runtimeHome, credential: original });
      const release = bindRetainedGoogleCredentialHome(managedHome, { companyId: "company-atomic", accountKey: managedHome });
      copyFault.phase = phase; copyFault.destination = destination; copyFault.source = source; copyFault.hits = 0;
      try {
        await expect(completeManagedNativeCredentialTurn(session)).rejects.toThrow("fixture " + phase);
        expect(copyFault.hits).toBe(1);
        expect(await readFile(destination, "utf8")).toBe(["rename-after", "directory-sync", "stage-remove", "runtime-remove"].includes(phase) ? refreshed : original);
        expect(await readFile(source, "utf8")).toBe(refreshed);
        expect((await stat(destination)).mode & 0o777).toBe(0o600);
        expect(await readdir(directory)).toEqual(["acp_token.json"]);
        copyFault.phase = "";
        const next = await prepareAntigravityRunnerCredentials({ managedHome, remote: false, environment: {} });
        expect(next.credential).toBe(refreshed);
        if (phase === "stage-remove") expect(copyFault.removals.filter(path => path === copyFault.failedRemoval)).toHaveLength(2);
        expect(close).toHaveBeenCalledOnce();
        await expect(access(source)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readdir(directory)).toEqual(["acp_token.json"]);
      } finally { copyFault.phase = ""; release(); }
    });
  it.each(["missing", "reset"])("retains staging cleanup when its runtime refresh is unexpectedly %s", async state => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    const original = credential("fixture-original"), refreshed = credential("fixture-refreshed");
    await writeFile(destination, original, { mode: 0o600 });
    await writeFile(source, refreshed, { mode: 0o600 });
    const turn = antigravityCredentialTurn({ managedHome, runtimeHome, credential: original });
    copyFault.phase = "stage-remove"; copyFault.destination = destination;
    await expect(turn.copyBack()).rejects.toThrow("fixture stage-remove");
    expect(await readFile(destination, "utf8")).toBe(refreshed);
    copyFault.phase = "";
    if (state === "missing") await rm(source);
    else await writeFile(source, original, { mode: 0o600 });
    await expect(turn.copyBack()).rejects.toThrow("handoff is invalid");
    await writeFile(source, refreshed, { mode: 0o600 });
    await turn.copyBack();
    expect(copyFault.removals.filter(path => path === copyFault.failedRemoval)).toHaveLength(2);
    await turn.remove();
    expect(await readFile(destination, "utf8")).toBe(refreshed);
    await expect(access(source)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rechecks destination generation after staging without overwriting a concurrent credential", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const directory = join(managedHome, "antigravity-acp"), destination = join(directory, "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    copyFault.phase = "generation-change"; copyFault.destination = destination;
    await expect(antigravityCredentialTurn({ managedHome, runtimeHome, credential: credential("fixture-original") }).copyBack()).rejects.toThrow("destination changed");
    expect(copyFault.hits).toBe(1);
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-concurrent"));
    expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
    expect(await readdir(directory)).toEqual(["acp_token.json"]);
  });
  it("does not remove a staging file that it failed to create exclusively", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    copyFault.phase = "stage-create"; copyFault.destination = destination;
    const turn = antigravityCredentialTurn({ managedHome, runtimeHome, credential: credential("fixture-original") });
    await expect(turn.copyBack()).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(copyFault.collisionPath, "utf8")).toBe("fixture-unowned-stage");
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-original"));
    expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
    copyFault.phase = "";
    await turn.copyBack();
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-refreshed"));
    expect(await readFile(copyFault.collisionPath, "utf8")).toBe("fixture-unowned-stage");
  });
  it("does not confirm a different generation after an uncertain successful rename", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json");
    const source = join(runtimeHome, "antigravity-acp", "auth-refresh.json");
    await writeFile(destination, credential("fixture-refreshed"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    copyFault.phase = "confirmation-change"; copyFault.destination = destination;
    await expect(antigravityCredentialTurn({ managedHome, runtimeHome, credential: credential("fixture-original") }).copyBack()).rejects.toThrow("destination changed");
    expect(copyFault.hits).toBe(1);
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-concurrent"));
    expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
  });
  it("rejects a hard-linked destination without changing either name", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json"), other = join(managedHome, "other.json");
    await writeFile(other, credential("fixture-original"), { mode: 0o600 });
    await link(other, destination);
    await writeFile(join(runtimeHome, "antigravity-acp", "auth-refresh.json"), credential("fixture-refreshed"), { mode: 0o600 });
    await expect(antigravityCredentialTurn({ managedHome, runtimeHome, credential: credential("fixture-original") }).copyBack()).rejects.toThrow("destination is invalid");
    expect(await readFile(other, "utf8")).toBe(credential("fixture-original"));
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-original"));
  });
  it("does not copy or scrub a successor's credentials after the controller detached", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const destination = join(managedHome, "antigravity-acp", "acp_token.json"), source = join(runtimeHome, "antigravity-acp", "acp_token.json");
    await writeFile(destination, credential("fixture-original"), { mode: 0o600 });
    await writeFile(source, credential("fixture-refreshed"), { mode: 0o600 });
    const close = vi.fn(async () => {}), detach = vi.fn(async () => {});
    const session = bindAntigravityCredentialTurn({ close, detachControllerForRestart: detach } as unknown as NativeSession,
      { managedHome, runtimeHome, credential: credential("fixture-original") });
    await session.detachControllerForRestart!();
    await session.close({ reason: "old controller" });
    expect(close).not.toHaveBeenCalled();
    expect(await readFile(destination, "utf8")).toBe(credential("fixture-original"));
    expect(await readFile(source, "utf8")).toBe(credential("fixture-refreshed"));
  });
  it("keeps a warm durable-writeback session alive across turns and retires, persists, and scrubs on close", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const order: string[] = [];
    const close = vi.fn(async () => { order.push("close"); });
    const saveRotation = vi.fn(async () => { order.push("saveRotation"); });
    const runtimeStore = {
      read: vi.fn(async () => credential("fixture-refreshed")),
      remove: vi.fn(async () => { order.push("remove"); }),
    };
    const scope = { companyId: "company-warm", accountKey: "grant-warm-1" };
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession, {
      managedHome,
      runtimeHome,
      credential: credential("fixture-original"),
      runtimeStore,
      saveRotation,
      cleanupScope: scope,
      deferHandoffToClose: true,
    });
    // Follow-up warm turns complete without retiring the provider or scrubbing runtime credentials.
    await completeManagedNativeCredentialTurn(session);
    await completeManagedNativeCredentialTurn(session);
    expect(order).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(saveRotation).not.toHaveBeenCalled();
    expect(runtimeStore.remove).not.toHaveBeenCalled();

    // Retirement (e.g. credential rotation/change or idle expiry) closes the process first,
    // persists any rotated refresh token, then scrubs runtime credentials.
    await session.close({ reason: "warm native session identity changed" });
    expect(order).toEqual(["close", "saveRotation", "remove"]);
    expect(close).toHaveBeenCalledOnce();
    expect(saveRotation).toHaveBeenCalledOnce();
    expect(runtimeStore.remove).toHaveBeenCalledOnce();
  });
  it("fences the Google account via cleanupScope when warm close writeback fails after turn-1 home removal", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const scope = { companyId: "company-warm-fail", accountKey: "grant-warm-2" };
    const releaseHome = bindRetainedGoogleCredentialHome(managedHome, scope);
    let failWriteback = true;
    const close = vi.fn(async () => {});
    const saveRotation = vi.fn(async () => {
      if (failWriteback) throw new Error("transient writeback failure");
    });
    const runtimeStore = {
      read: vi.fn(async () => credential("fixture-refreshed")),
      remove: vi.fn(async () => {}),
    };
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession, {
      managedHome,
      runtimeHome,
      credential: credential("fixture-original"),
      runtimeStore,
      saveRotation,
      cleanupScope: scope,
      deferHandoffToClose: true,
    });
    await completeManagedNativeCredentialTurn(session);
    // Simulate turn 1's disposable managed home being unbound and removed while the warm session lives on.
    releaseHome();
    await rm(managedHome, { recursive: true, force: true });

    await expect(session.close({ reason: "warm native session identity changed" })).rejects.toThrow("transient writeback failure");
    expect(close).toHaveBeenCalledOnce();
    expect(runtimeStore.remove).not.toHaveBeenCalled();
    // Next same-account action is still fenced by cleanupScope until writeback succeeds.
    await expect(reconcileRetainedGoogleCleanup(scope)).rejects.toThrow("unfinished credential cleanup");
    failWriteback = false;
    await expect(reconcileRetainedGoogleCleanup(scope)).resolves.toBeUndefined();
    expect(runtimeStore.remove).toHaveBeenCalledOnce();
  });
  it("keeps one close owner across warm follow-up re-binds so turn 2 saves the final rotation without turn 1 deleting it", async () => {
    const managedHome1 = await home(), managedHome2 = await home(), runtimeHome = await home();
    const order: string[] = [];
    const close = vi.fn(async () => { order.push("close"); });
    const remove1 = vi.fn(async () => { order.push("remove1"); });
    const remove2 = vi.fn(async () => { order.push("remove2"); });
    const saveTurn1 = vi.fn(async () => { order.push("saveTurn1"); });
    const saveTurn2 = vi.fn(async () => { order.push("saveTurn2"); });
    const scope = { companyId: "company-warm-rebind", accountKey: "grant-warm-rebind" };

    // Turn 1 binds the warm session.
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession, {
      managedHome: managedHome1,
      runtimeHome,
      credential: credential("fixture-gen-1"),
      runtimeStore: { read: vi.fn(async () => credential("fixture-gen-1")), remove: remove1 },
      saveRotation: saveTurn1,
      cleanupScope: scope,
      deferHandoffToClose: true,
    });
    await completeManagedNativeCredentialTurn(session);
    expect(order).toEqual([]);

    // Turn 2 re-binds the same warm session after advancing the saved hash through liveWriteback.
    bindAntigravityCredentialTurn(session, {
      managedHome: managedHome2,
      runtimeHome,
      credential: credential("fixture-gen-2"),
      runtimeStore: { read: vi.fn(async () => credential("fixture-gen-3")), remove: remove2 },
      saveRotation: saveTurn2,
      cleanupScope: scope,
      deferHandoffToClose: true,
    });
    await completeManagedNativeCredentialTurn(session);
    expect(order).toEqual([]);

    // Closing the warm session runs ONLY turn 2's saveRotation and remove, never turn 1's stale wrapper.
    await session.close({ reason: "warm idle expiry" });
    expect(order).toEqual(["close", "saveTurn2", "remove2"]);
    expect(close).toHaveBeenCalledOnce();
    expect(saveTurn1).not.toHaveBeenCalled();
    expect(remove1).not.toHaveBeenCalled();
    expect(saveTurn2).toHaveBeenCalledOnce();
    expect(remove2).toHaveBeenCalledOnce();
  });

  it("retries close() on reconcileRetainedGoogleCleanup when a non-runnerd close fails transiently instead of permanently poisoning the grant", async () => {
    const managedHome = await home(), runtimeHome = await home();
    const scope = { companyId: "company-close-retry", accountKey: "grant-close-retry" };
    let closeFailuresRemaining = 2;
    const close = vi.fn(async () => {
      if (closeFailuresRemaining > 0) {
        closeFailuresRemaining -= 1;
        throw new Error("fixture transient close failure");
      }
    });
    const saveRotation = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const session = bindAntigravityCredentialTurn({ close } as unknown as NativeSession, {
      managedHome,
      runtimeHome,
      credential: credential("fixture-original"),
      runtimeStore: { read: vi.fn(async () => credential("fixture-refreshed")), remove },
      saveRotation,
      cleanupScope: scope,
      deferHandoffToClose: true,
    });

    // Initial close fails without a runnerd retirementProofs entry.
    await expect(session.close({ reason: "predecessor retirement" })).rejects.toThrow("fixture transient close failure");
    expect(close).toHaveBeenCalledTimes(1);
    expect(saveRotation).not.toHaveBeenCalled();

    // First reconcile retries close(), which still fails -> stays fail-closed without running handoff.
    await expect(reconcileRetainedGoogleCleanup(scope))
      .rejects.toMatchObject({ details: { code: "ai_credential_cleanup_pending" } });
    expect(close).toHaveBeenCalledTimes(2);
    expect(saveRotation).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    // Next reconcile retries close(), which now succeeds -> runs saveRotation + remove and clears the fence.
    await expect(reconcileRetainedGoogleCleanup(scope)).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(3);
    expect(saveRotation).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();

    // Subsequent reconciles are no-ops.
    await expect(reconcileRetainedGoogleCleanup(scope)).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(3);
  });
});
