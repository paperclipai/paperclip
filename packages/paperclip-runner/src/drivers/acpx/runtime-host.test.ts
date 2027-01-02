import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createPiLaunchSpec } from "./pi-acp-runtime.js";
import { createCopilotToolEvidence } from "./copilot-tool-evidence.js";
import { readNativeSemanticReceipt, type SemanticToolResult } from "../semantic-tool-receipt.js";
import { validateAcpxRichEvent } from "./profile-extensions.js";
import type { CanonicalProviderEvent } from "../../provider-events.js";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_PAPERCLIP_MCP_SERVER, antigravityPlanModeAllows } from "./antigravity-plan-mode.js";
import { canonicalRunnerToolName } from "../runner-tool-bridge.js";

import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  nativeRuntimePromptDigest,
  type NativeRuntimeContextSnapshot,
} from "../../contracts/runtime-context.js";
import { releaseMaterializedNativeRuntimeSkills } from "../runtime-context-materializer.js";
import { openQualifiedAcpxRuntime } from "./acpx-runtime-adapter.js";
import { acpxSidecarErrorCode } from "../../cli/acpx-sidecar-input.js";
import { stageManagedCodexCredential } from "./codex-credentials.js";
import { assertAcpxCredentialFileAdmissible } from "./credential-file.js";
import type {
  VerifiedAcpxCommandLease,
  VerifiedAcpxInstallation,
} from "./installation-integrity.js";
import { acpxProfileSupportsHostParking, resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import type { AcpxExpectedSessionIdentity } from "./sidecar-protocol.js";
import { acpxProviderSessionIdentity } from "./recovery-identity.js";
import {
  prepareAcpxRuntimeSandbox,
  type AcpxRuntimeSandbox,
} from "./runtime-sandbox.js";
import {
  AcpxRuntimeHost,
  type AcpxRuntimeHostDependencies,
  type AcpxRuntimePort,
  type AcpxRuntimePortOpenOptions,
  type AcpxRuntimeTurn,
} from "./runtime-host.js";

const temporaryDirectories: string[] = [];
// A published skill snapshot is sealed read-only by `protectStagedTree`
// (runtime-context-materializer.ts:125, :133). Only
// `releaseMaterializedNativeRuntimeSkills` restores write permission before
// removal. `hostFixture` records every sandbox's skills home here as soon as
// the sandbox exists, before the materialize step that seals it and before
// any later step in the same open() call can fail or stall past this file's
// per-test timeout. `afterEach` releases every recorded home first, so a
// forced-open directory removal never has to unlink inside a sealed tree.
const materializedSkillsHomes: string[] = [];
const admissionControllers: AbortController[] = [];
const pendingAdmissionOpenings = new Set<Promise<void>>();
const pendingAdmissionCleanups = new Set<Promise<void>>();

// A credential or sandbox poll in this file can run behind a real retry
// envelope, not a mocked one. `stageManagedCodexCredential` first joins any
// in-flight quarantine recovery (codex-credentials.ts:183, :610-625). That
// recovery makes up to `MAX_AUTONOMOUS_CREDENTIAL_CLEANUP_ATTEMPTS` (8)
// attempts (codex-credentials.ts:19). The backoff between attempts is 10,
// 20, 40, 80, 160, 320, and 640 ms — 1,270 ms in total
// (codex-credentials.ts:558, :578-582). Each attempt can also run one real
// directory fsync. `DIRECTORY_SYNC_OPERATION_TIMEOUT_MS` (1,000 ms,
// codex-credentials.ts:18, :569, :1304) bounds that fsync. So one full
// recovery pass can cost up to 1,270 ms of backoff plus 8,000 ms of bounded
// fsync waits.
//
// When a pass does not clear the quarantine,
// `recoverQuarantinedCredentialCleanup` joins one more bounded attempt (up
// to 1,000 ms) before it gives up (codex-credentials.ts:616-619). So the
// full documented recovery path costs at least 8,000 + 1,270 + 1,000 =
// 10,270 ms. The vitest default `vi.waitFor` deadline is 1,000 ms, smaller
// than a single one of those inner bounds. So a poll can time out even
// though the call is still in progress.
//
// The helper deadline below adds margin on top of the 10,270 ms documented
// floor for the real filesystem work each attempt also does (two file
// removals and an intent-file delete, none of them bounded by
// `DIRECTORY_SYNC_OPERATION_TIMEOUT_MS`) and for this helper's own 50 ms
// poll granularity and Node event-loop scheduling jitter. A 30-second
// per-test budget keeps this wait reachable under the vitest per-test
// timeout, even for a test that runs the helper more than once.
const ACPX_OPERATION_WAIT_DEADLINE_MS = 15_000;
const ACPX_LONG_WAIT_TEST_TIMEOUT_MS = 30_000;

/**
 * Poll a credential or sandbox operation. Use a deadline derived from the
 * real retry envelope described above. Unlike a bare `vi.waitFor`, report
 * the last observed error when the deadline expires. Each attempt of
 * `callback` is itself bounded by the remaining deadline, so a callback
 * that stays pending cannot outlast the helper deadline and reach the
 * enclosing vitest per-test timeout instead.
 */
async function waitForAcpxOperation<T>(
  callback: () => T | Promise<T>,
): Promise<T> {
  const deadline = Date.now() + ACPX_OPERATION_WAIT_DEADLINE_MS;
  let lastError: unknown = new Error(
    "no attempt of this ACPX operation settled before the deadline",
  );
  for (;;) {
    try {
      return await runAcpxOperationAttempt(callback, deadline);
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const detail =
        lastError instanceof Error
          ? (lastError.stack ?? lastError.message)
          : String(lastError);
      throw new Error(
        `ACPX operation did not settle within ${ACPX_OPERATION_WAIT_DEADLINE_MS}ms. Last observed error: ${detail}`,
        { cause: lastError },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Run one attempt of `callback`, bounded by the time remaining until
 * `deadline`. A callback that is still pending when the remaining time
 * runs out rejects with a timeout error instead of blocking the retry
 * loop past the helper deadline.
 *
 * A rejected attempt does not cancel `callback`. If `callback` later
 * resolves to a `ManagedCodexCredentialLease`, close that lease so its
 * kernel lock and active lease generation do not stay allocated for the
 * rest of the test run.
 */
async function runAcpxOperationAttempt<T>(
  callback: () => T | Promise<T>,
  deadline: number,
): Promise<T> {
  const remainingMs = Math.max(0, deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const callbackResult = Promise.resolve().then(callback);
  void callbackResult.then(
    (value) => {
      if (timedOut) void closeLateCredentialLease(value);
    },
    () => undefined,
  );
  try {
    return await Promise.race([
      callbackResult,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(
            new Error(
              `ACPX operation attempt did not settle within the remaining ${remainingMs}ms of the helper deadline`,
            ),
          );
        }, remainingMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Close `value` if it is a `ManagedCodexCredentialLease` (or another lease
 * with the same `close()` shape). Swallow a close failure so cleanup of one
 * late lease cannot mask the original test failure.
 */
async function closeLateCredentialLease(value: unknown): Promise<void> {
  if (
    typeof value === "object" &&
    value !== null &&
    "close" in value &&
    typeof (value as { close: unknown }).close === "function"
  ) {
    await (value as { close(): Promise<void> }).close().catch(() => undefined);
  }
}

afterEach(async () => {
  for (const controller of admissionControllers.splice(0)) {
    if (!controller.signal.aborted) {
      controller.abort(new Error("ACPX runtime host test cleanup"));
    }
  }
  await Promise.all([...pendingAdmissionOpenings]);
  await Promise.all([...pendingAdmissionCleanups]);
  // Release every sealed skills tree before the plain `rm` below. `rm` does
  // not restore write permission, so a tree still sealed at this point would
  // otherwise fail with EACCES and hide the real test failure.
  // Cancelled opens can reuse one home. Parallel cleanup must visit it once.
  await Promise.all(
    [...new Set(materializedSkillsHomes.splice(0))]
      .map((skillsHome) => releaseMaterializedNativeRuntimeSkills(skillsHome)),
  );
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("ACPX runtime host", () => {
  it.each(["copilot", "cursor"] as const)("reports missing %s credentials as credential admission", async agent => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(async () => runtimePort());
    const failure = await AcpxRuntimeHost.open({ ...fixture.options, agent, model:"gpt-5.6-sol",
      permissionMode:"approve-all",environment:{} }, fixture.dependencies({openRuntime})).catch(error => error);
    expect(failure).toMatchObject({code:agent === "copilot" ? "COPILOT_AUTH_REQUIRED" : "CURSOR_CREDENTIALS_MISSING"});
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_CREDENTIAL");
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
  });
  it("retains binding admission when the selected workspace is missing", async () => {
    const fixture = await hostFixture();
    await rm(fixture.options.workingDirectory,{recursive:true});
    const openRuntime = vi.fn(async () => runtimePort());
    const dependencies = fixture.dependencies({openRuntime});
    const verifyInstallation = vi.fn(dependencies.verifyInstallation!);
    const failure = await AcpxRuntimeHost.open({ ...fixture.options,agent:"codex",model:"gpt-5.6-sol",
      permissionMode:"approve-all" }, {...dependencies,verifyInstallation}).catch(error => error);
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_BINDING");
    expect(verifyInstallation).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
  });
  it("retains the admission stage when provider classification replaces the error", async () => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(async () => { throw new Error("Unauthorized private-token-canary"); });
    const failure = await AcpxRuntimeHost.open({ ...fixture.options, agent: "copilot", model: "gpt-5.6-sol",
      permissionMode: "approve-all", environment: {COPILOT_GITHUB_TOKEN:"synthetic-test-token"} }, fixture.dependencies({openRuntime})).catch(error => error);
    expect(failure).toMatchObject({code:"COPILOT_AUTH_REQUIRED"});
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_RUNTIME");
    expect(failure.message).not.toContain("private-token-canary");
    expect(openRuntime).toHaveBeenCalledOnce();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });
  it("reports failed Pi skill materialization as skills admission before launch", async () => {
    const fixture = await hostFixture();
    const digest = "0".repeat(64);
    const bundle = {schema:NATIVE_RUNTIME_ASSET_SCHEMA,digest,manifestDigest:digest,
      rootPath:join(fixture.root,"missing-assigned-skill"),fileCount:1,totalBytes:1};
    const snapshot = {prompt:{revision:PAPERCLIP_EXECUTION_PROMPT_REVISION,text:PAPERCLIP_EXECUTION_PROMPT,digest:nativeRuntimePromptDigest()},
      instructions:{entryPath:"AGENTS.md",bundle},skills:[{key:"assigned",runtimeName:"assigned",versionId:"v1",bundle}],
      mcp:{assignmentSetId:"none",digest,bindingId:null}};
    const context = {...snapshot,aggregateDigest:canonicalNativeRuntimeContextDigest(snapshot)};
    const openRuntime = vi.fn(async () => runtimePort());
    const failure = await AcpxRuntimeHost.open({ ...fixture.options, agent:"pi",model:"anthropic/claude-sonnet-5",
      piThinkingLevel:"low",permissionMode:"approve-all",providerPolicy:{readOnly:false},runtimeContext:context },fixture.dependencies({openRuntime})).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain("missing-assigned-skill");
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_SKILLS");
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
  });
  it("admits Claude instructions larger than the provider-delivered bound and passes them to the provider", async () => {
    const fixture = await hostFixture();
    const systemInstructions = "x".repeat(54_734);
    const openRuntime = vi.fn(async (_options: { systemInstructions?: string }) => runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) }));
    const host = await AcpxRuntimeHost.open({ ...fixture.options, agent: "claude", model: "claude-sonnet-5", permissionMode: "approve-all",
      providerPolicy: { readOnly: false }, systemInstructions }, fixture.dependencies({ openRuntime }));
    try {
      expect(openRuntime).toHaveBeenCalledOnce();
      expect(openRuntime.mock.calls[0]![0].systemInstructions).toBe(systemInstructions);
    } finally { await host.close({ reason: "instructions admitted" }); }
  });
  it.each([
    { agent: "pi" as const, model: "anthropic/claude-sonnet-5", bytes: 32 * 1024 + 1, extra: { piThinkingLevel: "low" as const } },
    { agent: "copilot" as const, model: "gpt-5.6-sol", bytes: 32 * 1024 + 1, extra: { environment: { COPILOT_GITHUB_TOKEN: "synthetic-test-token" } } },
    { agent: "claude" as const, model: "claude-sonnet-5", bytes: 256 * 1024 + 1, extra: {} },
  ])("reports oversized $agent instructions as instructions admission before launch", async ({ agent, model, bytes, extra }) => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(async () => runtimePort());
    const failure = await AcpxRuntimeHost.open({ ...fixture.options, agent, model, permissionMode: "approve-all",
      providerPolicy: { readOnly: false }, systemInstructions: "x".repeat(bytes), ...extra }, fixture.dependencies({ openRuntime })).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/instructions exceed their bounded size/);
    expect(acpxSidecarErrorCode(failure)).toBe("ACPX_ADMISSION_INSTRUCTIONS");
    expect(openRuntime).not.toHaveBeenCalled();
  });
  it.each(["installation", "sandbox", "credential", "runtime"] as const)("retains the failed %s admission stage through the sidecar boundary", async stage => {
    const fixture = await hostFixture();
    const failure = new Error("private-token-canary");
    const openRuntime = vi.fn(async () => { throw failure; });
    const dependencies = fixture.dependencies({ openRuntime });
    if (stage === "installation") dependencies.verifyInstallation = async () => { throw failure; };
    if (stage === "sandbox") dependencies.prepareSandbox = async () => { throw failure; };
    if (stage === "credential") dependencies.stageCredential = async () => { throw failure; };
    const rejected = await AcpxRuntimeHost.open({ ...fixture.options, agent: "codex", model: "gpt-5.6-sol",
      permissionMode: "approve-all", environment: { OPENAI_API_KEY: "synthetic-test-key" } }, dependencies).catch(error => error);
    expect(rejected).toBe(failure);
    expect(acpxSidecarErrorCode(rejected)).toBe(`ACPX_ADMISSION_${stage.toUpperCase()}`);
    if (stage !== "runtime") expect(openRuntime).not.toHaveBeenCalled();
    if (stage === "runtime") expect(fixture.commandClose).toHaveBeenCalledOnce();
  });
  it("rejects preconfigured Codex before admission resources or runtime launch", async () => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(), prepareSandbox = vi.fn();
    await expect(AcpxRuntimeHost.open({ ...fixture.options, agent: "codex", model: "gpt-5.6-sol", permissionMode: "approve-all",
      environment: { HOME: fixture.root, PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" },
    }, fixture.dependencies({ openRuntime, prepareSandbox }))).rejects.toThrow("cannot protect Runner state");
    expect(prepareSandbox).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"] as const)("rejects preconfigured read-only %s before provider admission", async agent => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn();
    await expect(AcpxRuntimeHost.open({ ...fixture.options, agent, model: "explicit-test-model", permissionMode: "approve-all",
      providerPolicy: { readOnly: true }, environment: { HOME: fixture.root, PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" },
    }, fixture.dependencies({ openRuntime }))).rejects.toThrow("preconfigured ACPX read-only execution is not supported");
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it.each(["approve-reads", "approve-paperclip", "deny-all"] as const)("rejects unqualified preconfigured permission mode %s before admission", async permissionMode => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn();
    await expect(AcpxRuntimeHost.open({ ...fixture.options, agent: "claude", model: "claude-sonnet-5", permissionMode,
      environment: { HOME: fixture.root, PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" },
    }, fixture.dependencies({ openRuntime }))).rejects.toThrow("requires ACPX approve-all");
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it.each(["claude"] as const)("keeps a stable private bridge namespace without editing %s user MCP configuration", async agent => {
    const fixture = await hostFixture();
    const home = join(fixture.root, "user-home");
    await mkdir(home);
    const config = join(home, "user-mcp.json");
    const contents = '{"mcpServers":{"paperclip":{"url":"http://127.0.0.1:3211/user"}}}';
    await writeFile(config, contents);
    const model = agent === "claude" ? "claude-sonnet-5" : "gpt-6.1-sol";
    const names: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const host = await AcpxRuntimeHost.open({ ...fixture.options, agent, model, permissionMode: "approve-all",
        environment: { HOME: home, PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" },
        semanticTools: { tools: [], handler: async () => ({}) },
      }, fixture.dependencies({ openRuntime: async options => {
        names.push(options.mcpServers[0]!.name);
        return runtimePort({ getStatus: async () => ({ models: { currentModelId: model } }) });
      } }));
      try {
        expect(names.at(-1)).toMatch(/^paperclip_runner_[a-f0-9]{16}$/);
        expect(await readFile(config, "utf8")).toBe(contents);
      } finally { await host.close({ reason: "private namespace verified" }); }
    }
    expect(names[1]).toBe(names[0]);
  });

  it.each([undefined, "plan", "ask"] as const)("requires observed Cursor mode %s in the host identity", async selected => {
    const fixture = await hostFixture();
    const mode = selected ?? "agent";
    const options = { ...fixture.options, agent: "cursor" as const, model: "explicit-test-model", mode: selected, permissionMode: "approve-all" as const, environment: { CURSOR_API_KEY: "test" } };
    const openRuntime = vi.fn(async (launch: AcpxRuntimePortOpenOptions) => {
      expect(launch.mode).toBe(mode);
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: options.model } }), identity: async () => ({ acpxRecordId: "record-1", backendSessionId: "backend-1", agentSessionId: "agent-1", mode: mode }) });
    });
    const host = await AcpxRuntimeHost.open(options, fixture.dependencies({ openRuntime }));
    expect(host.identity().mode).toBe(mode);
    await host.close({ reason: "mode test complete" });
  });

  it("rejects missing observed Cursor mode and mode supplied to another provider", async () => {
    const fixture = await hostFixture();
    const port = runtimePort({ getStatus: async () => ({ models: { currentModelId: "explicit-test-model" } }) });
    const openRuntime = vi.fn(async () => port);
    const options = { ...fixture.options, agent: "cursor" as const, model: "explicit-test-model", permissionMode: "approve-all" as const, environment: { CURSOR_API_KEY: "test" } };
    await expect(AcpxRuntimeHost.open(options, fixture.dependencies({ openRuntime }))).rejects.toThrow(/Provider mode does not match/);
    expect(port.close).toHaveBeenCalled();
    openRuntime.mockClear();
    await expect(AcpxRuntimeHost.open({ ...options, agent: "codex", model: "gpt-5.6-sol", mode: "plan" }, fixture.dependencies({ openRuntime }))).rejects.toThrow(/does not support configurable/);
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it("shares a preconfigured Claude home across sessions without staging or scrubbing credentials", async () => {
    const fixture = await hostFixture();
    const home = join(fixture.root, "user-home");
    const claudeHome = join(home, ".claude");
    await mkdir(claudeHome, { recursive: true });
    const auth = join(claudeHome, ".credentials.json");
    await writeFile(auth, '{"user_owned":true}');
    const stageCredential = vi.fn();
    const options = { ...fixture.options, agent: "claude" as const, model: "claude-sonnet-5", permissionMode: "approve-all" as const,
      environment: { HOME: home, CLAUDE_CONFIG_DIR: claudeHome, PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" } };
    const opened: AcpxRuntimeHost[] = [];
    try {
      for (const normalizedSessionId of ["session-one", "session-two"]) {
        opened.push(await AcpxRuntimeHost.open({ ...options, normalizedSessionId }, {
          ...fixture.dependencies({ openRuntime: async () => runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) }) }), stageCredential,
        }));
      }
      expect(stageCredential).not.toHaveBeenCalled();
      expect(await readFile(auth, "utf8")).toBe('{"user_owned":true}');
      await expect(AcpxRuntimeHost.open({ ...options, normalizedSessionId: "session-one" },
        fixture.dependencies({ openRuntime: async () => runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) }) }))).rejects.toThrow();
    } finally { await Promise.all(opened.map(host => host.close({ reason: "verified" }))); }
    expect(await readFile(auth, "utf8")).toBe('{"user_owned":true}');
  });

  it("leaves an active Claude owner's effort settings unchanged when a second opener loses the lifetime lease", async () => {
    const fixture = await hostFixture();
    let settingsPath = "";
    const openRuntime = vi.fn(async () => runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) }));
    const dependencies = fixture.dependencies({ openRuntime });
    const prepare = dependencies.prepareSandbox!;
    dependencies.prepareSandbox = async input => {
      const sandbox = await prepare(input);
      settingsPath = join(sandbox.agentHomeDirectory, "settings.json");
      return sandbox;
    };
    const options = { ...fixture.options, agent: "claude" as const, model: "claude-sonnet-5", permissionMode: "approve-all" as const };
    const host = await AcpxRuntimeHost.open(options, dependencies);
    try {
      const ownedSettings = `${JSON.stringify({ ...JSON.parse(await readFile(settingsPath, "utf8")), effortLevel: "high", activeOwnerMarker: true })}\n`;
      await writeFile(settingsPath, ownedSettings, { mode: 0o600 });
      await expect(AcpxRuntimeHost.open(options, dependencies)).rejects.toThrow("already has an active lease");
      expect(await readFile(settingsPath, "utf8")).toBe(ownedSettings);
      expect(openRuntime).toHaveBeenCalledTimes(1);
    } finally { await host.close({ reason: "ownership regression complete" }); }
    const nextOwner = await waitForAcpxOperation(() => AcpxRuntimeHost.open(options, dependencies));
    try {
      expect(JSON.parse(await readFile(settingsPath, "utf8"))).not.toHaveProperty("activeOwnerMarker");
      expect(openRuntime).toHaveBeenCalledTimes(2);
    } finally { await nextOwner.close({ reason: "next owner complete" }); }
  });

  it.each([false, true])("cancels Claude startup promptly while retaining its settings write and lease (late failure: %s)", async failWrite => {
    const fixture = await hostFixture();
    const controller = new AbortController();
    let announceWrite!: () => void;
    let finishWrite!: () => void;
    const writeStarted = new Promise<void>(resolve => { announceWrite = resolve; });
    const writePending = new Promise<void>(resolve => { finishWrite = resolve; });
    const openRuntime = vi.fn(async () => runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) }));
    const dependencies = fixture.dependencies({ openRuntime });
    const prepare = dependencies.prepareSandbox!;
    dependencies.prepareSandbox = async input => {
      const sandbox = await prepare(input);
      const initialize = sandbox.initializeOwnedConfiguration;
      return { ...sandbox, initializeOwnedConfiguration: async () => {
        announceWrite();
        await writePending;
        if (failWrite) throw new Error("settings write failed after cancellation");
        await initialize?.();
      } };
    };
    const options = { ...fixture.options, agent: "claude" as const, model: "claude-sonnet-5", permissionMode: "approve-all" as const };
    const opening = AcpxRuntimeHost.open({ ...options, signal: controller.signal }, dependencies);
    const rejected = expect(opening).rejects.toThrow("settings admission cancelled");
    try {
      await writeStarted;
      controller.abort(new Error("settings admission cancelled"));
      await runAcpxOperationAttempt(() => rejected, Date.now() + 1_000);
      expect(openRuntime).not.toHaveBeenCalled();
      await expect(AcpxRuntimeHost.open(options, fixture.dependencies({ openRuntime }))).rejects.toThrow("already has an active lease");
    } finally { finishWrite(); }
    await rejected;
    expect(openRuntime).not.toHaveBeenCalled();
    const nextOwner = await waitForAcpxOperation(() => AcpxRuntimeHost.open(options, fixture.dependencies({ openRuntime })));
    await nextOwner.close({ reason: "cancelled initializer ownership released" });
  });

  it.each(["deny-all", "approve-all"] as const)("admits the compact assigned MCP catalog through PRP with %s policy", async permissionMode => {
    const fixture = await hostFixture();
    const runtimeContext = { skills: [], mcp: { bindingId: "assigned-run" } } as unknown as NativeRuntimeContextSnapshot;
    const catalog = ["paperclip_search_assigned_tools", "paperclip_call_assigned_tool"].map(name => ({ name, inputSchema: { type: "object" } }));
    const readOnly = permissionMode === "deny-all";
    const handler = vi.fn(async () => ({ value: "assigned result" }));
    let bridge: { url: string; bearerToken: string } | undefined;
    const options = { ...fixture.options, agent: "claude" as const, model: "claude-sonnet-5",
      permissionMode, providerPolicy: { readOnly }, runtimeContext,
      semanticTools: { tools: catalog, handler } };
    const openRuntime = vi.fn(async (launch: AcpxRuntimePortOpenOptions) => {
      expect(launch.permissionMode).toBe(permissionMode);
      expect(launch.launchEnvironment.PAPERCLIP_RUNNER_HOME_MODE).toBeUndefined();
      expect(launch.mcpServers.map(server => server.name)).toEqual(["paperclip"]);
      if (!("url" in launch.mcpServers[0])) throw new Error("missing tool bridge");
      bridge = launch.mcpServers[0];
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) });
    });
    const dependencies = fixture.dependencies({ openRuntime });
    const prepare = dependencies.prepareSandbox!;
    dependencies.prepareSandbox = input => { expect(input.providerPolicy?.readOnly).toBe(readOnly); return prepare(input); };
    await expect(AcpxRuntimeHost.open(options, dependencies)).rejects.toThrow("assigned native MCP launch binding is unavailable");
    await expect(AcpxRuntimeHost.open({ ...options, assignedMcpTransport: "prp", semanticTools: undefined }, dependencies)).rejects.toThrow("assigned native MCP launch binding is unavailable");
    expect(openRuntime).not.toHaveBeenCalled();
    const host = await AcpxRuntimeHost.open({ ...options, assignedMcpTransport: "prp" }, dependencies);
    try {
      for (const tool of catalog) {
        const response = await fetch(bridge!.url, { method: "POST", headers: {
          Authorization: `Bearer ${bridge!.bearerToken}`, "Content-Type": "application/json",
        }, body: JSON.stringify({ jsonrpc: "2.0", id: tool.name, method: "tools/call", params: { name: tool.name, arguments: {} } }) });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ id: tool.name, result: { content: expect.any(Array) } });
        expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ tool: tool.name, arguments: {} }));
      }
      expect(handler).toHaveBeenCalledTimes(catalog.length);
    } finally { await host.close({ reason: "PRP assignment verified" }); }
    expect(openRuntime).toHaveBeenCalledTimes(1);
  });

  it.each([
    { agent: "claude" as const, model: "claude-sonnet-5", environment: {} },
    { agent: "codex" as const, model: "gpt-5.6-sol", environment: { OPENAI_API_KEY: "synthetic-test-key" } },
    { agent: "cursor" as const, model: "explicit-test-model", environment: { CURSOR_API_KEY: "test" } },
  ])("admits a relayed $agent run with a binding id and ignores a previous-release gateway binding", async ({ agent, model, environment }) => {
    const fixture = await hostFixture();
    const retiredGateway = {
      PAPERCLIP_NATIVE_MCP_NAME: "paperclip-assigned",
      PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3211/mcp/gateways/previous-release",
      PAPERCLIP_NATIVE_MCP_TOKEN: "previous-release-gateway-token-".repeat(2),
    };
    let launch: AcpxRuntimePortOpenOptions | undefined;
    const host = await AcpxRuntimeHost.open({
      ...fixture.options, agent, model, permissionMode: "approve-all",
      runtimeContext: { skills: [], instructions: {}, mcp: { bindingId: "assigned-run" } } as unknown as NativeRuntimeContextSnapshot,
      environment: { ...environment, ...retiredGateway },
      assignedMcpTransport: "prp",
      semanticTools: { tools: [], handler: async () => ({}) },
    }, fixture.dependencies({ openRuntime: async options => {
      launch = options;
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: model } }),
        ...(agent === "cursor" ? { identity: async () => ({ acpxRecordId: "record-1", backendSessionId: "backend-1", agentSessionId: "agent-1", mode: "agent" }) } : {}) });
    } }));
    try {
      expect(launch!.mcpServers.map(server => server.name)).toEqual(["paperclip"]);
      for (const name of Object.keys(retiredGateway)) expect(launch!.launchEnvironment).not.toHaveProperty(name);
      expect(JSON.stringify(launch!.launchEnvironment)).not.toContain("previous-release");
    } finally { await host.close({ reason: "relayed admission verified" }); }
  });

  it.each([false, true])("keeps stdio registration session-local and omits it for readOnly=%s", async readOnly => {
    const fixture = await hostFixture();
    const command = join(fixture.root, "desktop-server");
    await writeFile(command, "#!/bin/sh\nexit 0\n", { mode: 0o555 });
    const binding = { name: "desktop", command: await realpath(command), args: ["mcp"], env: { HOME: fixture.root },
      sha256: `sha256:${createHash("sha256").update(await readFile(command)).digest("hex")}`,
      serialResource: join(fixture.root, "cua.sock") };
    let servers: AcpxRuntimePortOpenOptions["mcpServers"] = [];
    const host = await AcpxRuntimeHost.open({ ...fixture.options, agent: "claude", model: "claude-sonnet-5",
      permissionMode: "approve-reads", providerPolicy: { readOnly },
      environment: { PAPERCLIP_NATIVE_MCP_STDIO: JSON.stringify([binding]), PAPERCLIP_NATIVE_MCP_PROXY: "/verified/runnerd" },
    }, fixture.dependencies({ openRuntime: async options => {
      servers = options.mcpServers;
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) });
    } }));
    try {
      const desktop = servers.find(server => server.name === "desktop");
      if (readOnly) expect(desktop).toBeUndefined();
      else expect(desktop).toMatchObject({ name: "desktop", command: "/verified/runnerd", runnerOwned: false, env: {} });
    } finally { await host.close({ reason: "stdio policy verified" }); }
  });

  it.each([
    ["approve-reads", ["mcp__paperclip__get_task_context"]],
    ["approve-paperclip", ["mcp__paperclip__create_task", "mcp__paperclip__get_task_context", "mcp__paperclip__reassign_task", "mcp__paperclip__write_document"]],
    ["deny-all", undefined],
  ] as const)("binds exact assigned Claude tools to %s before provider launch", async (permissionMode, allow) => {
    const fixture = await hostFixture();
    const dependencies = fixture.dependencies({
      openRuntime: async (options) => {
        const settings = JSON.parse(await readFile(
          join(options.launchEnvironment.CLAUDE_CONFIG_DIR!, "settings.json"),
          "utf8",
        ));
        expect(settings.permissions).toEqual({ ...(allow ? { allow } : {}), deny: ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"] });
        expect(options.mcpServers).toMatchObject([
          { name: "paperclip", runnerOwned: true },
        ]);
        return runtimePort({
          getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }),
        });
      },
    });
    const host = await AcpxRuntimeHost.open({
      ...fixture.options,
      agent: "claude",
      model: "claude-sonnet-5",
      permissionMode,
      semanticTools: {
        tools: ["get_task_context", "write_document", "create_task", "reassign_task", "unknown_read"].map((name) => ({
          name,
          inputSchema: { type: "object" },
          // Supplied hints cannot grant write or unknown operations read access.
          annotations: { readOnlyHint: true, effect: "read" },
        })),
        handler: async () => ({}),
      },
    }, dependencies);
    await host.close({ reason: "read permission verified" });
  });

  it("resumes a Claude session saved by the previous release and withholds self-scheduling tools on relaunch", async () => {
    const fixture = await hostFixture();
    const tools = {
      tools: [{ name: "get_task_context", inputSchema: { type: "object" } }],
      handler: async () => ({}),
    };
    const launches: Array<{ env: Readonly<NodeJS.ProcessEnv>; settings: Record<string, unknown>; restoring: boolean }> = [];
    const dependencies = fixture.dependencies({
      openRuntime: async (options) => {
        launches.push({
          env: options.launchEnvironment,
          settings: JSON.parse(await readFile(join(options.launchEnvironment.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8")),
          restoring: options.resumeIdentity !== undefined,
        });
        return runtimePort({ getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }) });
      },
    });
    const open = (expectedIdentity?: AcpxExpectedSessionIdentity) => AcpxRuntimeHost.open({
      ...fixture.options, agent: "claude", model: "claude-sonnet-5", permissionMode: "approve-reads",
      semanticTools: tools, ...(expectedIdentity ? { expectedIdentity } : {}),
    }, dependencies);

    const first = await open();
    const savedIdentity = acpxProviderSessionIdentity(first.identity(), first.binding());
    await first.close({ reason: "previous release parked the session" });
    const claudeHome = launches[0]!.env.CLAUDE_CONFIG_DIR!;
    const previousReleaseSettings = {
      model: "claude-sonnet-5", availableModels: ["claude-sonnet-5"],
      permissions: { allow: ["mcp__paperclip__get_task_context"] },
    };
    await writeFile(join(claudeHome, "settings.json"), `${JSON.stringify(previousReleaseSettings)}\n`, { mode: 0o600 });
    const transcript = join(claudeHome, "projects", "workspace", "agent-1.jsonl");
    await mkdir(join(claudeHome, "projects", "workspace"), { recursive: true });
    await writeFile(transcript, "{\"type\":\"user\",\"message\":\"saved by the previous release\"}\n");

    await expect(open({ ...savedIdentity, providerLifetimeFenceCandidates: [51000, 51001, 51002] }))
      .rejects.toMatchObject({ code: "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH" });
    expect(launches).toHaveLength(1);
    const resumed = await open(savedIdentity);
    try {
      expect(resumed.identity()).toEqual(first.identity());
      expect(launches[1]!.restoring).toBe(true);
      expect(launches[1]!.env.CLAUDE_CONFIG_DIR).toBe(claudeHome);
      expect(launches[1]!.env.CLAUDE_CODE_DISABLE_CRON).toBe("1");
      expect(launches[1]!.settings).toEqual({
        ...previousReleaseSettings,
        permissions: { ...previousReleaseSettings.permissions, deny: ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"] },
      });
      expect(await readFile(transcript, "utf8")).toContain("saved by the previous release");
    } finally {
      await resumed.close({ reason: "previous-release session resumed" });
    }
  });

  it("loads assigned Claude skills before launch and refreshes them when reopening", async () => {
    const fixture = await hostFixture();
    const skillRoot = join(fixture.root, "assigned-source");
    await mkdir(join(skillRoot, "references"), { recursive: true });
    await writeFile(join(skillRoot, "SKILL.md"), "---\nname: assigned\ndescription: Read the reference.\n---\nRead references/answer.txt.");
    await writeFile(join(skillRoot, "references", "answer.txt"), "ASSIGNED_SKILL_MARKER");
    const digest = "0".repeat(64);
    const bundle = {
      schema: NATIVE_RUNTIME_ASSET_SCHEMA,
      digest,
      manifestDigest: digest,
      rootPath: skillRoot,
      fileCount: 2,
      totalBytes: 100,
    };
    const snapshot = {
      prompt: {
        revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
        text: PAPERCLIP_EXECUTION_PROMPT,
        digest: nativeRuntimePromptDigest(),
      },
      instructions: { entryPath: "AGENTS.md", bundle },
      skills: [{ key: "assigned", runtimeName: "assigned", versionId: "v1", bundle }],
      mcp: { assignmentSetId: "none", digest, bindingId: null },
    } satisfies Omit<NativeRuntimeContextSnapshot, "aggregateDigest">;
    const context = {
      ...snapshot,
      aggregateDigest: canonicalNativeRuntimeContextDigest(snapshot),
    };
    let skillsHome = "";
    const providerStartTurn = vi.fn(() => runtimeTurn());
    let assigned = true;
    let expectedReference = "ASSIGNED_SKILL_MARKER";
    // Prepare the real sandbox once. Each reopen still exercises the host's
    // real skill refresh, including changed references and removed assignments,
    // without repeating unrelated durable directory and file writes. Sandbox
    // preparation itself also has dedicated runtime-sandbox coverage.
    const dependencies = fixture.dependencies({
      reuseSandbox: true,
      openRuntime: async (options) => {
        skillsHome = join(options.launchEnvironment.CLAUDE_CONFIG_DIR!, "skills");
        expect(await readdir(skillsHome)).toEqual(assigned ? ["assigned"] : []);
        if (assigned) {
          const reference = join(skillsHome, "assigned", "references", "answer.txt");
          expect(await readFile(reference, "utf8")).toBe(expectedReference);
          expect(await readFile(join(skillsHome, "assigned", "SKILL.md"), "utf8"))
            .toBe(await readFile(join(skillRoot, "SKILL.md"), "utf8"));
          expect((await stat(reference)).mode & 0o222).toBe(0);
        }
        return runtimePort({
          startTurn: providerStartTurn,
          getStatus: async () => ({ models: { currentModelId: "claude-sonnet-5" } }),
        });
      },
    });
    const options = {
      ...fixture.options,
      agent: "claude" as const,
      model: "claude-sonnet-5",
      permissionMode: "deny-all" as const,
    };
    try {
      // Fresh open and a provider reopen both have the complete bundle.
      for (let index = 0; index < 2; index += 1) {
        const host = await AcpxRuntimeHost.open(
          { ...options, runtimeContext: context },
          dependencies,
        );
        let message = JSON.stringify({
          schema: "paperclip.native-model-envelope.v2",
          task: { description: "Use /assigned", prompt: "A new direct user request" },
          interactionResponses: index ? [{ response: { status: "accepted" } }] : [],
        });
        if (index === 1) {
          // The provider command is internal overhead, not part of the caller's
          // 1 MiB allowance. Keep the exact envelope even at that boundary.
          message += " ".repeat(1024 * 1024 - Buffer.byteLength(message));
          expect(() => host.startTurn({ text: `${message} `, requestId: "oversized" }))
            .toThrow("turn text exceeds its bounded size");
        }
        host.startTurn({ text: message, requestId: `skill-turn-${index}` });
        expect(providerStartTurn).toHaveBeenLastCalledWith({
          text: `/assigned ${message}`, requestId: `skill-turn-${index}`,
        });
        await host.close({ reason: "reopen test" });
        // A changed source must replace the prior materialized revision on resume.
        expectedReference = "UPDATED_ASSIGNED_SKILL_MARKER";
        await writeFile(join(skillRoot, "references", "answer.txt"), expectedReference);
        await writeFile(join(skillRoot, "SKILL.md"), "---\nname: assigned\ndescription: Updated instructions.\n---\nRead references/answer.txt before responding.");
      }
      // The prepared native envelope v3 carries the selected skill explicitly;
      // its task object intentionally has no internal description field. Keep
      // this boundary covered across a fresh open and a provider reopen.
      for (let index = 0; index < 2; index += 1) {
        const host = await AcpxRuntimeHost.open(
          { ...options, runtimeContext: context },
          dependencies,
        );
        const message = JSON.stringify({
          schema: "paperclip.native-model-envelope.v3",
          requestedSkills: ["assigned"],
          task: {
            identifier: "PAP-1",
            title: "Assigned task",
            prompt: "A prepared direct user request",
            workMode: "standard",
          },
          interactionResponses: index ? [{ response: { status: "accepted" } }] : [],
        });
        host.startTurn({ text: message, requestId: `prepared-skill-turn-${index}` });
        expect(providerStartTurn).toHaveBeenLastCalledWith({
          text: `/assigned ${message}`,
          requestId: `prepared-skill-turn-${index}`,
        });
        await host.close({ reason: "prepared envelope reopen test" });
      }
      // The same agent's next ordinary task must not inherit the command.
      const ordinary = await AcpxRuntimeHost.open(
        { ...options, runtimeContext: context }, dependencies,
      );
      const ordinaryMessage = JSON.stringify({
        schema: "paperclip.native-model-envelope.v2",
        task: { description: "An ordinary task", prompt: "Mention /assigned in a note" },
      });
      ordinary.startTurn({ text: ordinaryMessage, requestId: "ordinary-task" });
      expect(providerStartTurn).toHaveBeenLastCalledWith({
        text: ordinaryMessage, requestId: "ordinary-task",
      });
      await ordinary.close({ reason: "ordinary task verified" });
      const ordinaryPrepared = await AcpxRuntimeHost.open(
        { ...options, runtimeContext: context }, dependencies,
      );
      const ordinaryPreparedMessage = JSON.stringify({
        schema: "paperclip.native-model-envelope.v3",
        requestedSkills: [],
        task: {
          identifier: "PAP-2",
          title: "An ordinary task",
          prompt: "Mention /assigned in a note",
          workMode: "standard",
        },
      });
      ordinaryPrepared.startTurn({ text: ordinaryPreparedMessage, requestId: "ordinary-prepared-task" });
      expect(providerStartTurn).toHaveBeenLastCalledWith({
        text: ordinaryPreparedMessage,
        requestId: "ordinary-prepared-task",
      });
      await ordinaryPrepared.close({ reason: "ordinary prepared task verified" });
      // No stale assignment survives a later launch without runtime context.
      assigned = false;
      const host = await AcpxRuntimeHost.open(options, dependencies);
      await host.close({ reason: "test complete" });
    } finally {
      if (skillsHome) await releaseMaterializedNativeRuntimeSkills(skillsHome);
    }
  });

  it("rejects a pre-aborted admission before acquiring provider resources", async () => {
    const fixture = await hostFixture();
    const controller = trackedAdmissionController();
    const cancellation = new Error("admission cancelled before start");
    controller.abort(cancellation);
    const openRuntime = vi.fn(async () => runtimePort());
    const verifyInstallation = vi.fn(
      fixture.dependencies({ openRuntime }).verifyInstallation!,
    );

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "claude",
          model: "claude-sonnet-5",
          permissionMode: "deny-all",
          signal: controller.signal,
        },
        {
          ...fixture.dependencies({ openRuntime }),
          verifyInstallation,
        },
      ),
    ).rejects.toBe(cancellation);

    expect(verifyInstallation).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
  });

  it("retains aborted sandbox preparation until its filesystem work settles", async () => {
    const fixture = await hostFixture();
    const controller = trackedAdmissionController();
    const cancellation = new Error("sandbox admission cancelled");
    const sandboxStarted = deferred<void>();
    const finishSandbox = deferred<void>();
    const retainedCleanups: Promise<void>[] = [];
    const stageCredential = vi.fn(async () => {
      throw new Error("credential staging must not start");
    });
    const openRuntime = vi.fn(async () => runtimePort());
    const dependencies = fixture.dependencies({ openRuntime });
    dependencies.stageCredential = stageCredential;
    dependencies.prepareSandbox = async (input) => {
      sandboxStarted.resolve(undefined);
      await finishSandbox.promise;
      return await prepareAcpxRuntimeSandbox(input);
    };
    dependencies.retainAdmissionCleanup = (cleanup) => {
      retainedCleanups.push(cleanup);
      trackAdmissionCleanup(cleanup);
    };
    const opening = trackAdmissionOpening(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "deny-all",
          signal: controller.signal,
        },
        dependencies,
      ),
    );
    await sandboxStarted.promise;

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    expect(retainedCleanups).toHaveLength(2);
    let sandboxCleanupSettled = false;
    void retainedCleanups[0]!.then(
      () => {
        sandboxCleanupSettled = true;
      },
      () => {
        sandboxCleanupSettled = true;
      },
    );
    await Promise.resolve();
    expect(sandboxCleanupSettled).toBe(false);

    finishSandbox.resolve(undefined);
    await expect(retainedCleanups[0]).resolves.toBeUndefined();
    expect(sandboxCleanupSettled).toBe(true);
    expect(stageCredential).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
  });

  it("settles retained admission work when aborted sandbox preparation rejects", async () => {
    const fixture = await hostFixture();
    const controller = trackedAdmissionController();
    const cancellation = new Error("sandbox admission cancelled");
    const sandboxStarted = deferred<void>();
    const finishSandbox = deferred<void>();
    const retainedCleanups: Promise<void>[] = [];
    const stageCredential = vi.fn(async () => {
      throw new Error("credential staging must not start");
    });
    const openRuntime = vi.fn(async () => runtimePort());
    const dependencies = fixture.dependencies({ openRuntime });
    dependencies.stageCredential = stageCredential;
    dependencies.prepareSandbox = async (input) => {
      sandboxStarted.resolve(undefined);
      await finishSandbox.promise;
      return await prepareAcpxRuntimeSandbox(input);
    };
    dependencies.retainAdmissionCleanup = (cleanup) => {
      retainedCleanups.push(cleanup);
      trackAdmissionCleanup(cleanup);
    };
    const opening = trackAdmissionOpening(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "deny-all",
          signal: controller.signal,
        },
        dependencies,
      ),
    );
    await sandboxStarted.promise;

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    expect(retainedCleanups).toHaveLength(2);

    finishSandbox.reject(new Error("sandbox preparation failed after abort"));
    await expect(retainedCleanups[0]).resolves.toBeUndefined();
    expect(stageCredential).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
  });

  it("scrubs credentials when abort wins before the adapter body starts", async () => {
    const fixture = await hostFixture();
    const controller = trackedAdmissionController();
    const cancellation = new Error("runtime admission cancelled before entry");
    const createRuntime = vi.fn();
    let credentialHome = "";
    const openRuntime = vi.fn((options: AcpxRuntimePortOpenOptions) => {
      credentialHome = options.launchEnvironment.CODEX_HOME!;
      // The host has scheduled its openRuntime callback and transferred the
      // staged credential to that pending admission. Abort before entering the
      // adapter so its pre-entry path must publish a completed cleanup proof.
      controller.abort(cancellation);
      return openQualifiedAcpxRuntime(options, { createRuntime });
    });

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "deny-all",
          environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
          signal: controller.signal,
        },
        fixture.dependencies({ openRuntime }),
      ),
    ).rejects.toBe(cancellation);

    expect(openRuntime).toHaveBeenCalledOnce();
    expect(createRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
    const authPath = join(credentialHome, "auth.json");
    const contender = await waitForAcpxOperation(() =>
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    );
    await contender.close();
    await expect(readFile(authPath)).rejects.toMatchObject({ code: "ENOENT" });

    const retryRuntime = runtimePort();
    const retryHost = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "deny-all",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => retryRuntime }),
    );
    await retryHost.close({ reason: "retry admission complete" });
    expect(retryRuntime.close).toHaveBeenCalledOnce();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("composes admission, isolation, model verification, and cleanup", async () => {
    const fixture = await hostFixture();
    let capturedEnvironment: Readonly<NodeJS.ProcessEnv> = {};
    const runtime = runtimePort({
      onClose: vi.fn(async () => undefined),
    });
    const dependencies = fixture.dependencies({
      openRuntime: async (options) => {
        capturedEnvironment = options.launchEnvironment;
        await writeFile(
          join(options.launchEnvironment.CODEX_HOME!, "auth.json"),
          '{"provider_generated":true}',
        );
        return runtime;
      },
    });

    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-reads",
        environment: {
          PATH: process.env.PATH,
          OPENAI_API_KEY: "launch-secret",
          HTTPS_PROXY: "https://proxy-user:proxy-secret@example.test",
        },
        systemInstructions: "Use the supplied runtime context.",
      },
      dependencies,
    );
    expect(host.identity()).toMatchObject({
      schema: "paperclip.runner.acpx-identity.v2",
      acpxRecordId: "record-1",
      requestedModel: "gpt-5.6-sol",
      permissionMode: "approve-reads",
    });
    const lifetimeFenceCandidates =
      host.identity().providerLifetimeFenceCandidates;
    expect(lifetimeFenceCandidates).toHaveLength(3);
    expect(new Set(lifetimeFenceCandidates).size).toBe(3);
    expect(
      lifetimeFenceCandidates.every((port) => port >= 49_152 && port <= 65_535),
    ).toBe(true);
    expect(capturedEnvironment.OPENAI_API_KEY).toBe("launch-secret");
    expect(host.persistedEnvironment().OPENAI_API_KEY).toBeUndefined();
    expect(host.persistedEnvironment().HTTPS_PROXY).toBeUndefined();
    const authPath = join(host.runtimeRoot(), "codex-home", "auth.json");
    await expect(readFile(authPath, "utf8")).resolves.toContain(
      "provider_generated",
    );

    await host.close({ reason: "test complete" });
    await expect(readFile(authPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it("revalidates a pinned workspace at the runtime-open boundary", async () => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(async () => runtimePort());
    const workspaceSubstituted = new Error("recovered workspace substituted");
    let assertions = 0;
    const assertWorkspaceHeld = vi.fn(() => {
      assertions += 1;
      if (assertions === 2) throw workspaceSubstituted;
    });

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "approve-reads",
          environment: {
            PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}",
          },
          assertWorkspaceHeld,
        },
        fixture.dependencies({ openRuntime }),
      ),
    ).rejects.toBe(workspaceSubstituted);

    expect(assertWorkspaceHeld).toHaveBeenCalledTimes(2);
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it.each(["claude", "codex", "copilot"] as const)("preloads essential task tools only for Claude through the host (%s)", async agent => {
    const fixture = await hostFixture();
    const model = agent === "claude" ? "claude-opus-5-5" : "gpt-5.6-sol";
    let bridge: Extract<AcpxRuntimePortOpenOptions["mcpServers"][number], { url: string }> | undefined;
    const environment = agent === "claude" ? { ANTHROPIC_API_KEY: "fixture-not-a-real-credential" }
      : agent === "copilot" ? { COPILOT_GITHUB_TOKEN: "fixture-not-a-real-credential" }
        : { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" };
    const host = await AcpxRuntimeHost.open({
      ...fixture.options, agent, model, permissionMode: "deny-all", environment,
      semanticTools: { tools: [{ name: "set_task_title", inputSchema: { type: "object", properties: {} } }], handler: async () => ({}) },
    }, fixture.dependencies({ openRuntime: async options => {
      bridge = options.mcpServers.find((server): server is NonNullable<typeof bridge> => "url" in server && server.runnerOwned);
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: model, availableModelIds: [model] } }) });
    } }));
    try {
      const response = await fetch(bridge!.url, {
        method: "POST", headers: { Authorization: `Bearer ${bridge!.bearerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const listed = await response.json() as { result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> } };
      expect(listed.result.tools.filter(tool => tool._meta?.["anthropic/alwaysLoad"] === true).map(({ name }) => name))
        .toEqual(agent === "claude" ? ["set_task_title", "paperclip_finish", "paperclip_block"] : []);
    } finally { await host.close({ reason: "tool preload verified" }); }
  });

  it("gives the Antigravity Plan-mode gate the bridge's served catalog, finish and block included", async () => {
    const fixture = await hostFixture();
    let opened: AcpxRuntimePortOpenOptions | undefined;
    const host = await AcpxRuntimeHost.open({
      ...fixture.options, agent: "codex", model: "gpt-5.6-sol", permissionMode: "deny-all",
      environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      semanticTools: { tools: [{ name: "write_document", inputSchema: { type: "object", properties: {} } }],
        privateTools: [{ name: "report_private_progress", inputSchema: { type: "object", properties: {} } }], handler: async () => ({}) },
    }, fixture.dependencies({ openRuntime: async options => { opened = options; return runtimePort(); } }));
    try {
      const bridge = urlBridge(opened!.mcpServers.find(server => server.runnerOwned)!);
      const response = await fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.bearerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const served = ((await response.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(tool => tool.name);
      expect(served).toEqual(expect.arrayContaining(["paperclip_finish", "paperclip_block"]));
      // Production derives the policy from the bridge's admitted names: the
      // served catalog plus private tools, finish and block included.
      expect([...opened!.paperclipTools!].sort()).toEqual([...served, "report_private_progress"].map(canonicalRunnerToolName).sort());
      const policy = { paperclipServerOwned: bridge.name === ANTIGRAVITY_PAPERCLIP_MCP_SERVER, paperclipTools: new Set(opened!.paperclipTools) };
      const call = (tool: string, server = bridge.name) => ({ raw: { toolCall: { title: `${server}_${tool}`, kind: "other",
        _meta: { mcp: { tool, server }, is_mcp_tool_call: true } } } });
      expect(antigravityPlanModeAllows(call("paperclip_finish"), policy)).toBe(true);
      expect(antigravityPlanModeAllows(call("paperclip_block"), policy)).toBe(true);
      expect(antigravityPlanModeAllows(call("write_document"), policy)).toBe(true);
      expect(antigravityPlanModeAllows(call("report_private_progress"), policy)).toBe(true);
      expect(antigravityPlanModeAllows(call("delete_company"), policy)).toBe(false);
      expect(antigravityPlanModeAllows({ raw: { toolCall: { title: "Run write_to_file?", kind: "edit" } } }, policy)).toBe(false);
    } finally { await host.close({ reason: "plan catalog verified" }); }
  });

  it("forwards semantic receipt capture through the real runtime host and authenticated bridge", async () => {
    const fixture = await hostFixture();
    const events: CanonicalProviderEvent[] = [];
    const evidence = createCopilotToolEvidence({ sessionId: "backend-1", turnId: "turn-1", workingDirectory: fixture.options.workingDirectory,
      active: () => true, emit: event => { validateAcpxRichEvent(event); events.push(JSON.parse(JSON.stringify(event))); } });
    let bridge: Extract<AcpxRuntimePortOpenOptions["mcpServers"][number], { url: string }> | undefined;
    const host = await AcpxRuntimeHost.open({ ...fixture.options, agent: "copilot", model: "gpt-5.6-sol",
      permissionMode: "deny-all", environment: { COPILOT_GITHUB_TOKEN: "fixture-not-a-real-credential" },
      semanticTools: { tools: [{ name: "get_task_context", inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
        handler: async () => ({ accepted: false }), captureSemanticReceipt: () => evidence.captureSemanticReceipt() },
    }, fixture.dependencies({ openRuntime: async options => { bridge = urlBridge(options.mcpServers[0]); return runtimePort(); } }));
    try {
      const response = await fetch(bridge!.url, { method: "POST", headers: { Authorization: `Bearer ${bridge!.bearerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_task_context", arguments: {} } }) });
      const body = await response.json() as { result: SemanticToolResult };
      const receipt = readNativeSemanticReceipt({ contents: body.result.content });
      expect(receipt).not.toBeNull();
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({ category: "paperclip_semantic_tool_receipt_v2", provenance: { sessionId: "backend-1", turnId: "turn-1" },
        details: expect.arrayContaining([{ name: "schema", value: "paperclip.semantic_tool_receipt.v2" }, { name: "normalizedInputSha256", value: "null" }, { name: "callIdentitySha256", value: receipt!.callIdentitySha256 }, { name: "resultSha256", value: receipt!.resultSha256 }]) });
    } finally { await host.close({ reason: "receipt forwarding verified" }); }
    await expect(fetch(bridge!.url)).rejects.toThrow();
  });

  it("owns an authenticated semantic bridge without persisting its secret", async () => {
    const fixture = await hostFixture();
    const handler = vi.fn(async ({ tool }) => ({ tool, ok: true }));
    let bridge:
      | { url: string; bearerToken: string; name: string; runnerOwned: boolean }
      | undefined;
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "deny-all",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
        semanticTools: {
          tools: [
            {
              name: "documents.read",
              description: "Read one document.",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
                additionalProperties: false,
              },
            },
          ],
          handler,
        },
      },
      fixture.dependencies({
        openRuntime: async (options) => {
          bridge = urlBridge(options.mcpServers[0]);
          return runtimePort();
        },
      }),
    );

    expect(bridge).toMatchObject({
      name: "paperclip",
      runnerOwned: true,
    });
    expect(new URL(bridge!.url).hostname).toBe("127.0.0.1");
    const response = await fetch(bridge!.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridge!.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "call-1",
        method: "tools/call",
        params: { name: "documents.read", arguments: { id: "doc-1" } },
      }),
    });
    expect(await response.json()).toMatchObject({
      result: { content: [{ text: '{"tool":"documents.read","ok":true}' }] },
    });
    expect(handler).toHaveBeenCalledOnce();
    expect(JSON.stringify(host.persistedEnvironment())).not.toContain(
      bridge!.bearerToken,
    );

    await host.close({ reason: "complete" });
    await expect(
      fetch(bridge!.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge!.bearerToken}` },
      }),
    ).rejects.toThrow();
  });

  it("rejects Pi without an explicit task policy before installation or runtime launch", async () => {
    const fixture = await hostFixture();
    const verifyInstallation = vi.fn();
    const openRuntime = vi.fn();
    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "pi" as never,
          model: "openrouter/deepseek/deepseek-v4-flash-0731",
          permissionMode: "approve-reads",
        },
        {
          verifyInstallation,
          openRuntime,
          reportRetainedCleanupFailure: vi.fn(),
        },
      ),
    ).rejects.toThrow("explicit task execution policy");
    expect(verifyInstallation).not.toHaveBeenCalled();
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it("binds Pi task policy independently of permissions and rejects an uninstalled candidate", async () => {
    const fixture = await hostFixture();
    const model = "openrouter/deepseek/deepseek-v4-flash-0731";
    const profile = resolveQualifiedAcpxProfile("pi", model);
    const openRuntime = vi.fn(async (options: AcpxRuntimePortOpenOptions) => {
      expect(options.launchEnvironment.PAPERCLIP_PI_READ_ONLY).toBe("1");
      expect(options.launchEnvironment.PAPERCLIP_PI_SYSTEM_INSTRUCTIONS).toBe("Bound instructions");
      expect(JSON.parse(options.launchEnvironment.PAPERCLIP_PI_READ_ROOTS!)).toEqual([]);
      expect(options.permissionMode).toBe("approve-all");
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: model } }), identity: async () => ({ acpxRecordId: "record-1", backendSessionId: "backend-1", agentSessionId: "agent-1", piThinkingLevel: "low" }) });
    });
    const options = { ...fixture.options, agent: "pi" as const, model, piThinkingLevel: "low" as const,
      permissionMode: "approve-all" as const, providerPolicy: { readOnly: true }, systemInstructions: "Bound instructions" };
    const host = await AcpxRuntimeHost.open(options, fixture.dependencies({
      verifyInstallation: async () => ({ commandDigest: profile.commandDigest,
        agentServerPackageJsonPath: join(fixture.root, "package.json"), agentRuntimePackageJsonPath: null,
        openCommand: async () => ({ spawn: () => { throw new Error("not used"); }, close: async () => {} }),
      }), openRuntime,
    }));
    await host.close({ reason: "policy verified" });
    expect(openRuntime).toHaveBeenCalledOnce();
  });

  it.each([undefined, "high"] as const)("retires Pi admission when the runtime reports thinking level %s", async piThinkingLevel => {
    const fixture = await hostFixture();
    const model = "custom-provider/caller-selected-model";
    const runtime = runtimePort({
      getStatus: async () => ({ models: { currentModelId: model } }),
      identity: async () => ({ acpxRecordId: "record-1", backendSessionId: "backend-1", agentSessionId: "agent-1",
        ...(piThinkingLevel === undefined ? {} : { piThinkingLevel }) }),
    });
    await expect(AcpxRuntimeHost.open({
      ...fixture.options, agent: "pi", model, piThinkingLevel: "low", permissionMode: "deny-all",
      providerPolicy: { readOnly: false },
    }, fixture.dependencies({ openRuntime: async () => runtime }))).rejects.toThrow(/thinking level/);
    expect(runtime.startTurn).not.toHaveBeenCalled();
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it.each(["cursor", "copilot", "pi"] as const)("binds %s agent files from each registered run copy, never ambient roots", async (agent) => {
    const fixture = await hostFixture();
    const copies = await mkdtemp(join(tmpdir(), "paperclip-agent-copies-"));
    temporaryDirectories.push(copies);
    const model = agent === "pi" ? "openrouter/deepseek/deepseek-v4-flash-0731" : "explicit-test-model";
    const options = { ...fixture.options, agent, model, ...(agent === "pi" ? { piThinkingLevel: "low" as const } : {}), permissionMode: "approve-all" as const,
      providerPolicy: { readOnly: false }, environment: { AGENT_HOME: "/ambient/other-agent", PAPERCLIP_PI_AGENT_HOME: "/ambient/other-agent",
        ...(agent === "pi" ? { OPENROUTER_API_KEY: "test" } : agent === "cursor" ? { CURSOR_API_KEY: "test" } : { COPILOT_GITHUB_TOKEN: "test" }),
      },
    };
    const opened: AcpxRuntimePortOpenOptions[] = [];
    const dependencies = fixture.dependencies({ openRuntime: async launch => {
      opened.push(launch);
      return runtimePort({ getStatus: async () => ({ models: { currentModelId: model } }), identity: async () => ({ acpxRecordId: "record-1", backendSessionId: "backend-1", agentSessionId: "agent-1", ...(agent === "cursor" ? { mode: launch.mode } : {}), ...(agent === "pi" ? { piThinkingLevel: launch.piThinkingLevel } : {}) }) });
    } });
    // Missing trusted context must not turn ambient values into authority.
    const withoutCopy = await AcpxRuntimeHost.open(options, dependencies);
    expect(opened.at(-1)!.launchEnvironment.AGENT_HOME).toBeUndefined();
    expect(opened.at(-1)!.launchEnvironment.PAPERCLIP_PI_AGENT_HOME).toBeUndefined();
    await withoutCopy.close({ reason: "no registered copy" });
    for (const run of ["first", "second"]) {
      const rootPath = join(copies, run); await mkdir(rootPath);
      const runtimeContext = { instructions: { workingCopy: { kind: "agent_files", rootPath, entryPath: "AGENTS.md" } }, skills: [], mcp: { bindingId: null } } as unknown as NativeRuntimeContextSnapshot;
      const host = await AcpxRuntimeHost.open({ ...options, runtimeContext }, dependencies);
      const launch = opened.at(-1)!;
      expect(launch.launchEnvironment.AGENT_HOME?.endsWith(`/${run}`)).toBe(true);
      expect(launch.launchEnvironment.PAPERCLIP_PI_AGENT_HOME).toBe(agent === "pi" ? launch.launchEnvironment.AGENT_HOME : undefined);
      expect(launch.launchEnvironment.HOME).not.toBe(launch.launchEnvironment.AGENT_HOME);
      if (run === "second") {
        await rename(rootPath, `${rootPath}-replaced`); await mkdir(rootPath);
        expect(() => launch.assertWorkspaceHeld?.()).toThrow("changed");
        expect(() => host.startTurn({ text: "test", requestId: "stale-directory" })).toThrow("changed");
      }
      await host.close({ reason: "registered copy test complete" });
    }
  });

  it("reopens Pi with the current registered home in a resumed child shell after prior copies are removed", async () => {
    const fixture = await hostFixture();
    const root = await realpath(fixture.root);
    const copies = await realpath(await mkdtemp(join(tmpdir(), "paperclip-pi-home-probe-")));
    temporaryDirectories.push(copies);
    const sessionHome = join(root, "pi-session-home");
    await mkdir(join(sessionHome, "sessions"), { recursive: true });
    const sessionPath = join(sessionHome, "sessions", "retained.jsonl");
    await writeFile(sessionPath, "retained provider session");
    const entrypoint = join(root, "inspect-launch.cjs");
    const extension = join(root, "extension.js");
    await writeFile(extension, "");
    // The child replaces only the provider/model boundary. Its shell inherits
    // the actual production launch spec, including the registered AGENT_HOME.
    await writeFile(entrypoint, `
      const { execFileSync } = require("node:child_process");
      const shell = execFileSync("/bin/bash", ["--noprofile", "--norc", "-c",
        'printf "%s\\n" "$AGENT_HOME"; cat "$AGENT_HOME/notes/warm-memory.txt"'],
        { encoding: "utf8", env: process.env });
      console.log(JSON.stringify({ shell,
        configuration: JSON.parse(process.env.PAPERCLIP_PI_RUNTIME_CONFIGURATION),
        arguments: process.argv.slice(2) }));
    `);
    const model = "openrouter/deepseek/deepseek-v4-flash-0731";
    const observed: Array<{ shell: string; configuration: { agentHome: string; instructions: string }; arguments: string[] }> = [];
    const dependencies = fixture.dependencies({ openRuntime: async launch => {
      const spec = createPiLaunchSpec({ cwd: fixture.options.workingDirectory, sessionPath }, {
        ...launch.launchEnvironment,
        PAPERCLIP_PI_NODE_EXECUTABLE: process.execPath,
        PAPERCLIP_PI_ENTRYPOINT: entrypoint,
        PAPERCLIP_PI_EXTENSION_PATH: extension,
        PI_CODING_AGENT_DIR: sessionHome,
      });
      observed.push(JSON.parse(execFileSync(spec.command, spec.args, {
        cwd: fixture.options.workingDirectory, env: spec.env, encoding: "utf8", timeout: 5_000,
      })));
      return runtimePort({
        getStatus: async () => ({ models: { currentModelId: model } }),
        identity: async () => ({ acpxRecordId: "same-record", backendSessionId: "same-session", agentSessionId: "same-session", piThinkingLevel: "low" }),
      });
    } });
    let priorHome = "/unregistered-ambient-home";
    for (const turn of [1, 2, 3]) {
      const agentHome = join(copies, `turn-${turn}`);
      await mkdir(join(agentHome, "notes"), { recursive: true });
      await writeFile(join(agentHome, "notes", "warm-memory.txt"), `T${turn}\n`);
      const instructions = `For this turn, AGENT_HOME is ${agentHome}.`;
      const runtimeContext = { instructions: { workingCopy: { kind: "agent_files", rootPath: agentHome, entryPath: "AGENTS.md" } }, skills: [], mcp: { bindingId: null } } as unknown as NativeRuntimeContextSnapshot;
      const host = await AcpxRuntimeHost.open({
        ...fixture.options, agent: "pi", model, piThinkingLevel: "low", permissionMode: "approve-all",
        providerPolicy: { readOnly: false }, runtimeContext, systemInstructions: instructions,
        environment: { OPENROUTER_API_KEY: "test-only", AGENT_HOME: priorHome, PAPERCLIP_PI_AGENT_HOME: priorHome },
      }, dependencies);
      try {
        expect(observed.at(-1)).toMatchObject({
          shell: `${agentHome}\nT${turn}\n`, configuration: { agentHome, instructions },
          arguments: expect.arrayContaining(["--session", sessionPath]),
        });
      } finally {
        await host.close({ reason: "credential-free home probe complete" });
      }
      await rm(agentHome, { recursive: true });
      priorHome = agentHome;
    }
    expect(observed).toHaveLength(3);
    expect(await readFile(sessionPath, "utf8")).toBe("retained provider session");
  });

  it("selects and verifies Claude's qualified reported model", async () => {
    const fixture = await hostFixture();
    let selected = false;
    const setModel = vi.fn(async (model: string) => {
      expect(model).toBe("claude-sonnet-5");
      selected = true;
    });
    const runtime = runtimePort({
      getStatus: async () => ({
        models: {
          currentModelId: selected ? "claude-sonnet-5" : "default",
          availableModelIds: ["default", "claude-sonnet-5"],
        },
      }),
      setModel,
    });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "claude",
        model: "claude-sonnet-5",
        permissionMode: "deny-all",
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );

    expect(setModel).toHaveBeenCalledOnce();
    expect(host.identity().effectiveModel).toBe("claude-sonnet-5");
    await host.close({ reason: "verified" });
  });

  it("rejects recovery drift before opening the provider", async () => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(async () => runtimePort());

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "claude",
          model: "claude-sonnet-5",
          permissionMode: "approve-reads",
          expectedIdentity: {
            kind: "acpx",
            normalizedSessionId: fixture.options.normalizedSessionId,
            acpxRecordId: "record-1",
            backendSessionId: "backend-1",
            agentSessionId: "agent-1",
            profileDigest: resolveQualifiedAcpxProfile(
              "claude",
              "claude-sonnet-5",
            ).commandDigest,
            workspaceDigest: `sha256:${"0".repeat(64)}`,
            requestedModel: "claude-sonnet-5",
            effectiveModel: "claude-sonnet-5",
            permissionMode: "approve-reads",
            providerLifetimeFenceCandidates: [60_001, 60_002, 60_003],
          },
        },
        fixture.dependencies({ openRuntime }),
      ),
    ).rejects.toThrow(/immutable session configuration/);
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it("rejects an injected installation that does not match the profile", async () => {
    const fixture = await hostFixture();
    const openRuntime = vi.fn(async () => runtimePort());
    const dependencies = fixture.dependencies({ openRuntime });
    dependencies.verifyInstallation = async () => ({
      commandDigest: `sha256:${"f".repeat(64)}`,
      agentServerPackageJsonPath: join(fixture.root, "package.json"),
      agentRuntimePackageJsonPath: null,
      openCommand: async () => {
        throw new Error("mismatched installation must not open");
      },
    });

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "claude",
          model: "claude-sonnet-5",
          permissionMode: "approve-all",
        },
        dependencies,
      ),
    ).rejects.toThrow(/does not match its profile/);
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it.each(["expired credential", "provider process died"])("cleans Grok credentials after failed initialization: %s", async (failure) => {
    const fixture = await hostFixture();
    let home = "";
    await expect(AcpxRuntimeHost.open({
      ...fixture.options, agent: "grok", model: "grok-4.7", permissionMode: "approve-reads",
      environment: { PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET: JSON.stringify({ "https://accounts.x.ai::11111111-1111-4111-8111-111111111111": { key: "test-expired", refresh_token: "test-refresh" } }) },
    }, fixture.dependencies({ openRuntime: async (options) => {
      home = options.launchEnvironment.GROK_HOME!;
      expect(options.permissionMode).toBe("approve-reads");
      expect(options.launchEnvironment).not.toHaveProperty("PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET");
      expect(await readFile(join(home, "auth.json"), "utf8")).toContain("test-expired");
      throw new Error(failure);
    } }))).rejects.toThrow(failure);
    for (const filename of ["auth.json", "auth-refresh.json"]) {
      await expect(readFile(join(home, filename))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it("ignores whitespace-only OAuth secret and credential-file placeholders during Grok and Antigravity API-key startup", async () => {
    const grokFixture = await hostFixture();
    const openGrok = vi.fn(async (options: Parameters<AcpxRuntimeHostDependencies["openRuntime"]>[0]) => {
      expect(options.launchEnvironment.XAI_API_KEY).toBe("xai-fixture-key");
      expect(options.launchEnvironment).not.toHaveProperty("PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET");
      expect(options.launchEnvironment).not.toHaveProperty("PAPERCLIP_ACPX_AUTH_JSON_FILE");
      throw new Error("grok api-key admitted");
    });
    const grokEnv = {
      XAI_API_KEY: "xai-fixture-key",
      PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET: "   ",
      PAPERCLIP_ACPX_AUTH_JSON_FILE: " \t\n ",
    };
    expect(assertAcpxCredentialFileAdmissible(grokEnv, "grok")).toBeUndefined();
    await expect(
      AcpxRuntimeHost.open(
        {
          ...grokFixture.options,
          agent: "grok",
          model: "grok-4.7",
          permissionMode: "approve-reads",
          managedCredentialSourcePath: assertAcpxCredentialFileAdmissible(grokEnv, "grok"),
          environment: grokEnv,
        },
        grokFixture.dependencies({ openRuntime: openGrok }),
      ),
    ).rejects.toThrow("grok api-key admitted");
    expect(openGrok).toHaveBeenCalledOnce();

    const agFixture = await hostFixture();
    const openAg = vi.fn(async (options: Parameters<AcpxRuntimeHostDependencies["openRuntime"]>[0]) => {
      expect(options.launchEnvironment.GEMINI_API_KEY).toBe("gemini-fixture-key");
      expect(options.launchEnvironment).not.toHaveProperty("PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET");
      expect(options.launchEnvironment).not.toHaveProperty("PAPERCLIP_ACPX_AUTH_JSON_FILE");
      const settings = JSON.parse(
        await readFile(join(options.launchEnvironment.GEMINI_HOME!, "antigravity-acp", "settings.json"), "utf8"),
      ) as { auth?: { type?: string } };
      expect(settings.auth?.type).toBe("gemini-api-key");
      throw new Error("antigravity api-key admitted");
    });
    const agEnv = {
      GEMINI_API_KEY: "gemini-fixture-key",
      PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: "   ",
      PAPERCLIP_ACPX_AUTH_JSON_FILE: "   ",
    };
    expect(assertAcpxCredentialFileAdmissible(agEnv, "antigravity")).toBeUndefined();
    await expect(
      AcpxRuntimeHost.open(
        {
          ...agFixture.options,
          agent: "antigravity",
          model: "gemini-3.8-flash-low",
          permissionMode: "approve-all",
          providerPolicy: { readOnly: false },
          managedCredentialSourcePath: assertAcpxCredentialFileAdmissible(agEnv, "antigravity"),
          environment: agEnv,
        },
        agFixture.dependencies({ openRuntime: openAg }),
      ),
    ).rejects.toThrow("antigravity api-key admitted");
    expect(openAg).toHaveBeenCalledOnce();
  });

  it("seeds Antigravity from its private host file and keeps both the secret and source path out of the harness environment", async () => {
    const fixture = await hostFixture();
    const source = join(fixture.root, "host-auth.json");
    const credential = {
      client_id: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
      client_secret: "fixture-client", refresh_token: "fixture-refresh", token_uri: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/aicode"],
    };
    await writeFile(source, JSON.stringify(credential), { mode: 0o600 });
    const openRuntime = vi.fn(async (options: Parameters<AcpxRuntimeHostDependencies["openRuntime"]>[0]) => {
      const home = options.launchEnvironment.GEMINI_HOME!;
      const unified = options.launchEnvironment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1";
      const file = unified ? join(home, "antigravity-cli", "antigravity-oauth-token") : join(home, "antigravity-acp", "acp_token.json");
      const saved = JSON.parse(await readFile(file, "utf8"));
      expect((unified ? saved.token : saved).refresh_token).toBe(credential.refresh_token);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(options.launchEnvironment)).not.toContain(source);
      expect(JSON.stringify(options.launchEnvironment)).not.toContain(credential.refresh_token);
      throw new Error("fixture finished");
    });
    await expect(AcpxRuntimeHost.open({ ...fixture.options, agent: "antigravity", model: "gemini-3.8-flash-low",
      permissionMode: "approve-all", providerPolicy: { readOnly: false },
      environment: { PAPERCLIP_ACPX_AUTH_JSON_FILE: source }, managedCredentialSourcePath: source,
    }, fixture.dependencies({ openRuntime }))).rejects.toThrow("fixture finished");
    expect(openRuntime).toHaveBeenCalledOnce();
  });

  const hostCredentialFiles = {
    codex: { model: "gpt-5.6-sol", permissionMode: "approve-all" as const, home: "CODEX_HOME",
      document: JSON.stringify({ tokens: { account_id: "account-1", access_token: "host-access", refresh_token: "host-refresh" }, last_refresh: "2026-01-01T00:00:00Z" }),
      refreshed: JSON.stringify({ tokens: { account_id: "account-1", access_token: "startup-access", refresh_token: "startup-refresh" }, last_refresh: "2026-01-02T00:00:00Z" }),
      inline: "PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET", apiKey: "OPENAI_API_KEY",
      malformed: JSON.stringify({ tokens: { access_token: "no-account" } }) },
    grok: { model: "grok-4.7", permissionMode: "approve-reads" as const, home: "GROK_HOME",
      document: JSON.stringify({ "https://accounts.x.ai::11111111-1111-4111-8111-111111111111": { key: "host-access", refresh_token: "host-refresh", expires_at: 1_767_225_600 } }),
      refreshed: JSON.stringify({ "https://accounts.x.ai::11111111-1111-4111-8111-111111111111": { key: "startup-access", refresh_token: "startup-refresh", expires_at: 1_767_312_000 } }),
      inline: "PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET", apiKey: "XAI_API_KEY",
      malformed: JSON.stringify({ "https://accounts.x.ai::11111111-1111-4111-8111-111111111111": { key: "host-access" } }) },
  } as const;

  it.each(["codex", "grok"] as const)("seeds the isolated %s home from a host credential file without exposing its path, and keeps a startup refresh for write-back across the next start", async agent => {
    const fixture = await hostFixture();
    const profile = hostCredentialFiles[agent];
    const source = join(fixture.root, "host-auth.json");
    await writeFile(source, profile.document, { mode: 0o600 });
    let home = "";
    await expect(AcpxRuntimeHost.open({
      ...fixture.options, agent, model: profile.model, permissionMode: profile.permissionMode,
      environment: { PAPERCLIP_ACPX_AUTH_JSON_FILE: source }, managedCredentialSourcePath: source,
    }, fixture.dependencies({ openRuntime: async options => {
      home = options.launchEnvironment[profile.home]!;
      expect(await readFile(join(home, "auth.json"), "utf8")).toBe(profile.document);
      expect((await stat(join(home, "auth.json"))).mode & 0o777).toBe(0o600);
      expect(options.launchEnvironment).not.toHaveProperty("PAPERCLIP_ACPX_AUTH_JSON_FILE");
      expect(JSON.stringify(options.launchEnvironment)).not.toContain(source);
      await writeFile(join(home, "auth.json"), profile.refreshed, { mode: 0o600 });
      throw new Error("provider stopped after seeding");
    } }))).rejects.toThrow("provider stopped after seeding");
    await expect(readFile(join(home, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "auth-refresh.json"), "utf8")).toBe(profile.refreshed);
    expect(await readFile(source, "utf8")).toBe(profile.document);
    await expect(AcpxRuntimeHost.open({
      ...fixture.options, agent, model: profile.model, permissionMode: profile.permissionMode,
      environment: { PAPERCLIP_ACPX_AUTH_JSON_FILE: source }, managedCredentialSourcePath: source,
    }, fixture.dependencies({ openRuntime: async options => {
      const next = options.launchEnvironment[profile.home]!;
      expect(next).toBe(home);
      expect(await readFile(join(next, "auth.json"), "utf8")).toBe(profile.document);
      expect(await readFile(join(next, "auth-refresh.json"), "utf8")).toBe(profile.refreshed);
      throw new Error("successor stopped after seeding");
    } }))).rejects.toThrow("successor stopped after seeding");
  });

  it.each(["codex", "grok"] as const)("fails %s admission for an ambiguous, relative or malformed host credential file", async agent => {
    const profile = hostCredentialFiles[agent];
    const fixture = await hostFixture();
    const source = join(fixture.root, "host-auth.json");
    const malformed = join(fixture.root, "malformed-auth.json");
    await writeFile(source, profile.document, { mode: 0o600 });
    await writeFile(malformed, profile.malformed, { mode: 0o600 });
    const cases: [string, NodeJS.ProcessEnv, RegExp][] = [
      [source, { [profile.inline]: profile.document }, /ambiguous/],
      [source, { [profile.apiKey]: "test-key" }, /ambiguous/],
      ["relative/auth.json", {}, /external absolute path/],
      [malformed, {}, /malformed/],
    ];
    for (const [path, environment, error] of cases) {
      const openRuntime = vi.fn();
      await expect(AcpxRuntimeHost.open({
        ...fixture.options, agent, model: profile.model, permissionMode: profile.permissionMode,
        environment, managedCredentialSourcePath: path,
      }, fixture.dependencies({ openRuntime }))).rejects.toThrow(error);
      expect(openRuntime).not.toHaveBeenCalled();
    }
  });

  it.each(["subscription", "api_key"])("retains only the final subscription snapshot after Codex exits: %s", async mode => {
    const fixture = await hostFixture();
    let home = "";
    const runtime = runtimePort({ onClose: async () => {
      // A refresh during provider shutdown must survive the lease's auth scrub.
      await writeFile(join(home, "auth.json"), '{"tokens":{"access_token":"final-refresh"}}', { mode: 0o600 });
    } });
    const host = await AcpxRuntimeHost.open({
      ...fixture.options, agent: "codex", model: "gpt-5.6-sol", permissionMode: "approve-all",
      environment: mode === "subscription"
        ? { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"tokens":{"access_token":"initial"}}' }
        : { OPENAI_API_KEY: "synthetic-key" },
    }, fixture.dependencies({ openRuntime: async options => {
      home = options.launchEnvironment.CODEX_HOME!;
      return runtime;
    } }));
    await host.close({ reason: "final snapshot verified" });
    await expect(readFile(join(home, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    if (mode === "subscription") {
      expect(await readFile(join(home, "auth-refresh.json"), "utf8")).toContain("final-refresh");
      expect((await stat(join(home, "auth-refresh.json"))).mode & 0o777).toBe(0o600);
    } else {
      await expect(readFile(join(home, "auth-refresh.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("cleans credentials and command leases when provider open fails", async () => {
    const fixture = await hostFixture();
    let authPath = "";
    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "approve-all",
          environment: {
            PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET:
              '{"tokens":{"access_token":"canary"}}',
          },
        },
        fixture.dependencies({
          openRuntime: async (options) => {
            authPath = join(options.launchEnvironment.CODEX_HOME!, "auth.json");
            throw new Error("provider failed");
          },
        }),
      ),
    ).rejects.toThrow("provider failed");
    await expect(readFile(authPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(authPath, "..", "auth-refresh.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it("retains failed admission cleanup until provider shutdown permits credential scrub", async () => {
    const fixture = await hostFixture();
    let authPath = "";
    let credentialHome = "";
    let resolveRetryClose!: () => void;
    const retryClose = new Promise<void>((resolve) => {
      resolveRetryClose = resolve;
    });
    const runtime = runtimePort({
      getStatus: async () => ({
        models: {
          currentModelId: "wrong-model",
          availableModelIds: ["wrong-model"],
        },
      }),
      onClose: vi
        .fn()
        .mockRejectedValueOnce(new Error("first admission cleanup failed"))
        .mockImplementationOnce(() => retryClose),
    });
    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "approve-all",
          environment: {
            PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET:
              '{"owner":"failed-admission"}',
          },
        },
        fixture.dependencies({
          openRuntime: async (options) => {
            credentialHome = options.launchEnvironment.CODEX_HOME!;
            authPath = join(credentialHome, "auth.json");
            return runtime;
          },
        }),
      ),
    ).rejects.toThrow(/initialization and cleanup failed/);

    await waitForAcpxOperation(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    await expect(readFile(authPath, "utf8")).resolves.toContain(
      "failed-admission",
    );
    await expect(
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    ).rejects.toThrow("already has an active lease");

    resolveRetryClose();
    await waitForAcpxOperation(async () => {
      await expect(readFile(authPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
    // File removal precedes kernel lease release. Wait for the lease itself so
    // this assertion cannot race between those two ordered cleanup steps.
    const contender = await waitForAcpxOperation(() =>
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    );
    await contender.close();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("bounds post-handshake model verification and cleans the runtime", async () => {
    const fixture = await hostFixture();
    const credential = credentialLeaseFixture(fixture.root);
    const getStatus = vi.fn(() => new Promise<never>(() => undefined));
    const runtime = runtimePort({
      getStatus,
    });
    const dependencies = fixture.dependencies({
      openRuntime: async () => runtime,
    });
    dependencies.stageCredential = vi.fn(async () => credential);
    dependencies.admissionVerificationTimeoutMs = 1;

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "approve-all",
          environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
        },
        dependencies,
      ),
    ).rejects.toThrow("admission verification exceeded its deadline");
    expect(dependencies.stageCredential).toHaveBeenCalledOnce();
    expect(getStatus).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(credential.close).toHaveBeenCalledOnce();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it("bounds post-handshake cleanup while retaining its exact owner", async () => {
    const fixture = await hostFixture();
    const credential = credentialLeaseFixture(fixture.root);
    let finishRuntimeClose!: () => void;
    const runtimeClose = new Promise<void>((resolve) => {
      finishRuntimeClose = resolve;
    });
    const runtime = runtimePort({
      getStatus: () => new Promise<never>(() => undefined),
      onClose: () => runtimeClose,
    });
    const dependencies = fixture.dependencies({
      openRuntime: async () => runtime,
    });
    dependencies.stageCredential = vi.fn(async () => credential);
    let retainedAdmissionCleanup: Promise<void> | null = null;
    dependencies.retainAdmissionCleanup = (cleanup) => {
      retainedAdmissionCleanup = cleanup;
    };
    dependencies.admissionVerificationTimeoutMs = 1;
    dependencies.admissionCleanupTimeoutMs = 1;

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "approve-all",
          environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
        },
        dependencies,
      ),
    ).rejects.toThrow("initialization and cleanup failed");
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(credential.close).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
    expect(retainedAdmissionCleanup).not.toBeNull();
    let cleanupSettled = false;
    void retainedAdmissionCleanup!.finally(() => {
      cleanupSettled = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    expect(cleanupSettled).toBe(false);

    finishRuntimeClose();
    await retainedAdmissionCleanup;
    expect(cleanupSettled).toBe(true);
    expect(credential.close).toHaveBeenCalledOnce();
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it("retains credential ownership when runtime shutdown fails until retry succeeds", async () => {
    const fixture = await hostFixture();
    let failClose = true;
    const runtime = runtimePort({
      onClose: vi.fn(async () => {
        if (failClose) throw new Error("runtime close failed");
      }),
    });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-all",
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}",
        },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );
    const authPath = join(host.runtimeRoot(), "codex-home", "auth.json");

    await expect(host.close({ reason: "first close" })).rejects.toThrow(
      /cleanup failed/,
    );
    await expect(readFile(authPath, "utf8")).resolves.toBe("{}");
    await expect(
      stageManagedCodexCredential({
        agentHomeDirectory: join(host.runtimeRoot(), "codex-home"),
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    ).rejects.toThrow("already has an active lease");
    expect(fixture.commandClose).toHaveBeenCalledOnce();
    failClose = false;
    await expect(
      host.close({ reason: "retry close" }),
    ).resolves.toBeUndefined();
    await expect(readFile(authPath)).rejects.toMatchObject({ code: "ENOENT" });
    const contender = await waitForAcpxOperation(() =>
      stageManagedCodexCredential({
        agentHomeDirectory: join(host.runtimeRoot(), "codex-home"),
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    );
    await contender.close();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("scrubs credentials only after the exact pending runtime close resolves", async () => {
    const fixture = await hostFixture();
    let resolveRuntimeClose!: () => void;
    const runtimeClose = new Promise<void>((resolve) => {
      resolveRuntimeClose = resolve;
    });
    const runtime = runtimePort({
      onClose: vi.fn(() => runtimeClose),
    });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-all",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );
    const credentialHome = join(host.runtimeRoot(), "codex-home");
    const authPath = join(credentialHome, "auth.json");

    const first = host.close({ reason: "runtime close pending" });
    await waitForAcpxOperation(() => expect(runtime.close).toHaveBeenCalledOnce());
    expect(fixture.commandClose).not.toHaveBeenCalled();
    const second = host.close({ reason: "same exact close" });
    await expect(readFile(authPath, "utf8")).resolves.toBe("{}");
    await expect(
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    ).rejects.toThrow("already has an active lease");
    expect(runtime.close).toHaveBeenCalledOnce();

    resolveRuntimeClose();
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(fixture.commandClose).toHaveBeenCalledOnce();
    await expect(readFile(authPath)).rejects.toMatchObject({ code: "ENOENT" });
    const contender = await waitForAcpxOperation(() =>
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    );
    await contender.close();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("retains the exact pending cleanup and command snapshot until runtime retirement", async () => {
    const fixture = await hostFixture();
    let resolveRuntimeClose!: () => void;
    const firstClose = new Promise<void>(resolve => { resolveRuntimeClose = resolve; });
    const runtime = runtimePort({
      onClose: vi
        .fn()
        .mockImplementationOnce(() => firstClose)
        .mockResolvedValueOnce(undefined),
    });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-all",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );

    const first = host.close({ reason: "first close stalls" });
    await waitForAcpxOperation(() => expect(runtime.close).toHaveBeenCalledOnce());
    const second = host.close({ reason: "same pending owner" });
    let settled = false;
    void Promise.all([first, second]).finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(fixture.commandClose).not.toHaveBeenCalled();
    resolveRuntimeClose();
    await Promise.all([first, second]);
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("retries only after the exact close outcome settles with failure", async () => {
    const fixture = await hostFixture();
    const runtime = runtimePort({
      onClose: vi
        .fn()
        .mockRejectedValueOnce(new Error("runtime close failed"))
        .mockResolvedValueOnce(undefined),
    });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-all",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );

    await expect(host.close({ reason: "first close" })).rejects.toThrow(
      /cleanup failed/,
    );
    await expect(
      host.close({ reason: "fresh attempt" }),
    ).resolves.toBeUndefined();
    await expect(
      host.close({ reason: "ownership released" }),
    ).resolves.toBeUndefined();
    expect(runtime.close).toHaveBeenCalledTimes(2);
  });

  it("admits one bounded turn and cancels it before shutdown", async () => {
    const fixture = await hostFixture();
    const turn = runtimeTurn();
    const startTurn = vi.fn(() => turn);
    const onElicitation = vi.fn();
    const onExtensionRequest = vi.fn();
    const onExtensionNotification = vi.fn();
    const onTerminalSessionFailure = vi.fn();
    const runtime = runtimePort({ startTurn });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-reads",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );

    expect(
      host.startTurn({
        text: "Complete the task.",
        requestId: "turn-1",
        onElicitation,
        onExtensionRequest,
        onExtensionNotification,
        onTerminalSessionFailure,
      }),
    ).toMatchObject({ requestId: turn.requestId, result: turn.result });
    expect(startTurn).toHaveBeenCalledWith({
      text: "Complete the task.",
      requestId: "turn-1",
      onElicitation,
      onExtensionRequest,
      onExtensionNotification,
      onTerminalSessionFailure,
    });
    expect(() =>
      host.startTurn({ text: "Concurrent", requestId: "turn-2" }),
    ).toThrow("already has an active turn");

    await host.interruptActiveTurn("user interrupt");
    expect(turn.cancel).toHaveBeenCalledWith({ reason: "user interrupt" });

    await host.close({ reason: "shutdown" });
    expect(turn.cancel.mock.calls.every(([intent]) => intent.reason === "user interrupt")).toBe(true);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(() => host.startTurn({ text: "Late", requestId: "turn-3" })).toThrow(
      "is closing",
    );
  });

  it("keeps host shutdown independent of a concurrent managed turn cancellation", async () => {
    const fixture = await hostFixture();
    const raw = runtimeTurn(); // Native cancel acknowledges, but never resolves result.
    const runtime = runtimePort({ startTurn: () => raw });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-reads",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );
    const managed = host.startTurn({ text: "Work", requestId: "turn-1" });
    // The host retains raw.cancel, so its shutdown cannot wait on the managed
    // cancellation which falls back to that same host's close promise.
    const closed = host.close({ reason: "controller shutdown" });
    const cancelled = managed.cancel({ reason: "operator stop" });
    await expect(Promise.all([closed, cancelled])).resolves.toEqual([undefined, undefined]);
    await expect(managed.result).resolves.toEqual({
      status: "cancelled", stopReason: "cancelled_after_runtime_close",
    });
    expect(host.isClosed()).toBe(true);
    expect(runtime.close).toHaveBeenCalledExactlyOnceWith({ reason: "controller shutdown" });
    expect(fixture.commandClose).toHaveBeenCalledOnce();
  });

  it("clones ephemeral capabilities and fences steering controls to an acknowledged active turn", async () => {
    const fixture = await hostFixture();
    const turn = runtimeTurn();
    const runtime = Object.assign(runtimePort({ startTurn: () => turn }), {
      steeringCapability: () => ({ steering: true, queuedFollowUp: true }),
      steerActiveTurn: vi.fn(async () => undefined),
      queueFollowUp: vi.fn(async () => undefined),
    });
    const clientCapabilities = { _meta: { fixture: { enabled: true } } };
    let observed: Record<string, unknown> | undefined;
    const host = await AcpxRuntimeHost.open({
      ...fixture.options, agent: "codex", model: "gpt-5.6-sol", permissionMode: "approve-reads",
      environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" }, clientCapabilities,
    }, fixture.dependencies({ openRuntime: async (options) => { observed = options.clientCapabilities; return runtime; } }));
    expect(observed).toEqual(clientCapabilities);
    expect(observed).not.toBe(clientCapabilities);
    await expect(host.steerActiveTurn("Early")).rejects.toThrow("active turn");
    host.startTurn({ text: "Start", requestId: "turn-1" });
    await expect(host.steerActiveTurn("Wrong turn", "turn-other")).rejects.toThrow("active turn");
    await host.steerActiveTurn("Steer", "turn-1");
    await host.queueFollowUp("Next", "turn-1");
    expect(runtime.steerActiveTurn).toHaveBeenCalledExactlyOnceWith("Steer", "turn-1");
    expect(runtime.queueFollowUp).toHaveBeenCalledExactlyOnceWith("Next", "turn-1");
    expect(runtime.startTurn).toHaveBeenCalledOnce();
    await host.close({ reason: "controls tested" });
    await expect(host.queueFollowUp("Too late", "turn-1")).rejects.toThrow("active turn");
  });

  it("rejects oversized turn inputs before calling the runtime", async () => {
    const fixture = await hostFixture();
    const runtime = runtimePort();
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-reads",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );

    expect(() => host.startTurn({ text: "ok", requestId: " " })).toThrow(
      "request id",
    );
    expect(() =>
      host.startTurn({ text: "x".repeat(1024 * 1024 + 1), requestId: "turn" }),
    ).toThrow("turn text");
    expect(runtime.startTurn).not.toHaveBeenCalled();
    await host.close({ reason: "complete" });
  });

  it("cleans runtime resources after a turn cancellation timeout", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await hostFixture();
      const turn = runtimeTurn();
      turn.cancel.mockImplementation(() => new Promise(() => undefined));
      const runtime = runtimePort({ startTurn: () => turn });
      const host = await AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "approve-reads",
          environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
        },
        fixture.dependencies({ openRuntime: async () => runtime }),
      );
      host.startTurn({ text: "Complete the task.", requestId: "turn-1" });

      const closing = host.close({ reason: "shutdown" });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(closing).rejects.toThrow(/cleanup failed/);
      expect(turn.cancel).toHaveBeenCalledOnce();
      expect(runtime.close).toHaveBeenCalledOnce();
      expect(fixture.commandClose).toHaveBeenCalledOnce();
      await expect(
        host.close({ reason: "observe completed cleanup" }),
      ).resolves.toBeUndefined();
      expect(turn.cancel).toHaveBeenCalledOnce();
      expect(runtime.close).toHaveBeenCalledOnce();
      expect(fixture.commandClose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains the cancellation handle while runtime cleanup remains retryable", async () => {
    const fixture = await hostFixture();
    const turn = runtimeTurn();
    let failRuntimeClose = true;
    const runtime = runtimePort({
      startTurn: () => turn,
      onClose: async () => {
        if (failRuntimeClose) throw new Error("runtime cleanup failed");
      },
    });
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-reads",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      fixture.dependencies({ openRuntime: async () => runtime }),
    );
    host.startTurn({ text: "Complete the task.", requestId: "turn-1" });
    const credentialHome = join(host.runtimeRoot(), "codex-home");
    const authPath = join(credentialHome, "auth.json");

    await expect(host.close({ reason: "first shutdown" })).rejects.toThrow(
      /cleanup failed/,
    );
    expect(turn.cancel).toHaveBeenCalledOnce();
    await expect(readFile(authPath, "utf8")).resolves.toBe("{}");
    await expect(
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    ).rejects.toThrow("already has an active lease");

    failRuntimeClose = false;
    await expect(
      host.close({ reason: "retry shutdown" }),
    ).resolves.toBeUndefined();
    expect(turn.cancel).toHaveBeenCalledTimes(2);
    expect(runtime.close).toHaveBeenCalledTimes(2);
    await expect(readFile(authPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains a settled turn when shutdown cleanup must be retried", async () => {
    const fixture = await hostFixture();
    const credential = credentialLeaseFixture(fixture.root);
    let settleTurn!: (value: Awaited<AcpxRuntimeTurn["result"]>) => void;
    const turn = {
      ...runtimeTurn(),
      result: new Promise<Awaited<AcpxRuntimeTurn["result"]>>((resolve) => {
        settleTurn = resolve;
      }),
    };
    let failRuntimeClose = true;
    const runtime = runtimePort({
      startTurn: () => turn,
      onClose: async () => {
        if (failRuntimeClose) throw new Error("runtime cleanup failed");
      },
    });
    const dependencies = fixture.dependencies({ openRuntime: async () => runtime });
    dependencies.stageCredential = vi.fn(async () => credential);
    const host = await AcpxRuntimeHost.open(
      {
        ...fixture.options,
        agent: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "approve-reads",
        environment: { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}" },
      },
      dependencies,
    );
    host.startTurn({ text: "Complete the task.", requestId: "turn-1" });

    const firstClose = host.close({ reason: "first shutdown" });
    settleTurn({ status: "completed", stopReason: "end_turn" });
    await expect(firstClose).rejects.toThrow(/cleanup failed/);
    expect(turn.cancel).toHaveBeenCalledOnce();
    expect(credential.close).not.toHaveBeenCalled();
    expect(host.isClosed()).toBe(false);

    failRuntimeClose = false;
    await expect(
      host.close({ reason: "retry shutdown" }),
    ).resolves.toBeUndefined();
    expect(turn.cancel).toHaveBeenCalledTimes(2);
    expect(runtime.close).toHaveBeenCalledTimes(2);
    expect(credential.close).toHaveBeenCalledOnce();
    expect(host.isClosed()).toBe(true);
  });

  it("closes a command lease that resolves after admission is aborted", async () => {
    const fixture = await hostFixture();
    const commandAdmission = deferred<VerifiedAcpxCommandLease>();
    const commandAdmissionStarted = deferred<void>();
    const lateCommandClose = vi.fn(async () => undefined);
    const openCommand = vi.fn(() => {
      commandAdmissionStarted.resolve(undefined);
      return commandAdmission.promise;
    });
    const openRuntime = vi.fn(async () => runtimePort());
    const controller = trackedAdmissionController();
    const cancellation = new Error("command admission cancelled");
    const profile = resolveQualifiedAcpxProfile("claude", "claude-sonnet-5");
    const opening = trackAdmissionOpening(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "claude",
          model: "claude-sonnet-5",
          permissionMode: "deny-all",
          signal: controller.signal,
        },
        {
          verifyInstallation: async () => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(fixture.root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand,
          }),
          // This test builds its own dependency object instead of
          // `fixture.dependencies()`, so it must record the skills home
          // itself. Command admission starts after the sandbox exists and
          // Claude's skills are already materialized and sealed, and abort
          // can land right there — before this test's own cleanup runs.
          prepareSandbox: async (sandboxInput) => {
            const sandbox = await prepareAcpxRuntimeSandbox(sandboxInput);
            materializedSkillsHomes.push(join(sandbox.agentHomeDirectory, "skills"));
            return sandbox;
          },
          openRuntime,
          retainAdmissionCleanup: trackAdmissionCleanup,
          reportRetainedCleanupFailure: vi.fn(),
        },
      ),
    );
    await commandAdmissionStarted.promise;

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    commandAdmission.resolve({
      spawn: () => {
        throw new Error("late command must not spawn");
      },
      close: lateCommandClose,
    });

    await waitForAcpxOperation(() => expect(lateCommandClose).toHaveBeenCalledOnce());
    expect(openRuntime).not.toHaveBeenCalled();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("closes a credential lease that resolves after admission is aborted", async () => {
    const fixture = await hostFixture();
    const lateCredentialPath = join(fixture.root, "late-auth.json");
    await writeFile(lateCredentialPath, '{"access_token":"canary"}');
    const credentialAdmission = deferred<{
      path: string;
      mode: "inline_json";
      lifetimeFenceFds: readonly [number, number];
      lifetimeFenceCandidates: readonly [number, number, number];
      activateLifetimeOwner(pid: number): Promise<void>;
      close(): Promise<void>;
    }>();
    const cleanupFailure = new Error("transient credential cleanup failure");
    let cleanupAttempts = 0;
    const lateCredentialClose = vi.fn(async () => {
      cleanupAttempts += 1;
      if (cleanupAttempts === 1) throw cleanupFailure;
      await rm(lateCredentialPath);
    });
    const reportRetainedCleanupFailure = vi.fn();
    const credentialAdmissionStarted = deferred<void>();
    const stageCredential = vi.fn(() => {
      credentialAdmissionStarted.resolve(undefined);
      return credentialAdmission.promise;
    });
    const openRuntime = vi.fn(async () => runtimePort());
    const controller = trackedAdmissionController();
    const cancellation = new Error("credential admission cancelled");
    const opening = trackAdmissionOpening(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "deny-all",
          signal: controller.signal,
        },
        {
          ...fixture.dependencies({
            openRuntime,
            reportRetainedCleanupFailure,
          }),
          stageCredential,
        },
      ),
    );
    await credentialAdmissionStarted.promise;

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    credentialAdmission.resolve({
      path: lateCredentialPath,
      mode: "inline_json",
      lifetimeFenceFds: [42, 43],
      lifetimeFenceCandidates: [60_001, 60_002, 60_003],
      activateLifetimeOwner: async () => undefined,
      close: lateCredentialClose,
    });

    await waitForAcpxOperation(() =>
      expect(lateCredentialClose).toHaveBeenCalledTimes(2),
    );
    await waitForAcpxOperation(async () =>
      expect(readFile(lateCredentialPath)).rejects.toMatchObject({
        code: "ENOENT",
      }),
    );
    expect(reportRetainedCleanupFailure).toHaveBeenCalledOnce();
    expect(reportRetainedCleanupFailure).toHaveBeenCalledWith({
      resource: "credential",
      attempt: 1,
      error: cleanupFailure,
    });
    expect(openRuntime).not.toHaveBeenCalled();
    expect(fixture.commandClose).not.toHaveBeenCalled();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("retains managed credentials until an aborted late runtime is closed", async () => {
    const fixture = await hostFixture();
    const runtimeAdmission = deferred<AcpxRuntimePort>();
    const runtimeAdmissionStarted = deferred<void>();
    const retryClose = deferred<void>();
    const lateRuntime = runtimePort({
      onClose: vi
        .fn()
        .mockRejectedValueOnce(new Error("late runtime close failed"))
        .mockImplementationOnce(() => retryClose.promise),
    });
    let receivedSignal: AbortSignal | undefined;
    let credentialHome = "";
    let bridgeUrl = "";
    const openRuntime = vi.fn((options) => {
      receivedSignal = options.signal;
      credentialHome = options.launchEnvironment.CODEX_HOME!;
      bridgeUrl = options.mcpServers[0]!.url;
      runtimeAdmissionStarted.resolve(undefined);
      return runtimeAdmission.promise;
    });
    const controller = trackedAdmissionController();
    const cancellation = new Error("runtime admission cancelled");
    const opening = trackAdmissionOpening(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "deny-all",
          environment: {
            PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: "{}",
          },
          signal: controller.signal,
          semanticTools: {
            tools: [],
            handler: async () => ({ ok: true }),
          },
        },
        fixture.dependencies({ openRuntime }),
      ),
    );
    await runtimeAdmissionStarted.promise;
    expect(receivedSignal).toBe(controller.signal);

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    expect(fixture.commandClose).toHaveBeenCalledOnce();
    await expect(fetch(bridgeUrl)).rejects.toThrow();
    const authPath = join(credentialHome, "auth.json");
    await expect(readFile(authPath, "utf8")).resolves.toBe("{}");
    await expect(
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    ).rejects.toThrow("already has an active lease");

    runtimeAdmission.resolve(lateRuntime);
    await waitForAcpxOperation(() => expect(lateRuntime.close).toHaveBeenCalledTimes(2));
    expect(lateRuntime.close).toHaveBeenNthCalledWith(1, {
      reason: "ACPX runtime admission aborted",
    });
    await expect(readFile(authPath, "utf8")).resolves.toBe("{}");
    await expect(
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    ).rejects.toThrow("already has an active lease");

    retryClose.resolve(undefined);
    await waitForAcpxOperation(async () => {
      await expect(readFile(authPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
    // File removal precedes kernel lease release. Wait for the lease itself so
    // this assertion cannot race between those two ordered cleanup steps.
    const contender = await waitForAcpxOperation(() =>
      stageManagedCodexCredential({
        agentHomeDirectory: credentialHome,
        environment: {
          PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: '{"owner":"contender"}',
        },
      }),
    );
    await contender.close();
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("scrubs credentials after rejected runtime cleanup is proven", async () => {
    const fixture = await hostFixture();
    const runtimeAdmission = deferred<AcpxRuntimePort>();
    const runtimeAdmissionStarted = deferred<void>();
    const providerCleanup = deferred<void>();
    const credentialClose = vi.fn(async () => undefined);
    const controller = trackedAdmissionController();
    const cancellation = new Error("runtime admission cancelled");
    const openRuntime = vi.fn((options: AcpxRuntimePortOpenOptions) => {
      options.retainFailedAdmissionCleanup(providerCleanup.promise);
      runtimeAdmissionStarted.resolve(undefined);
      return runtimeAdmission.promise;
    });
    const opening = trackAdmissionOpening(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "codex",
          model: "gpt-5.6-sol",
          permissionMode: "deny-all",
          signal: controller.signal,
        },
        {
          ...fixture.dependencies({ openRuntime }),
          stageCredential: async () => ({
            path: join(fixture.root, "auth.json"),
            mode: "inline_json",
            lifetimeFenceFds: [42, 43],
            lifetimeFenceCandidates: [60_001, 60_002, 60_003],
            activateLifetimeOwner: async () => undefined,
            close: credentialClose,
          }),
        },
      ),
    );
    await runtimeAdmissionStarted.promise;

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    const cleanupFailure = new Error("provider survived forced cleanup");
    runtimeAdmission.reject(new AggregateError([cancellation, cleanupFailure]));
    await new Promise((resolve) => setImmediate(resolve));

    expect(credentialClose).not.toHaveBeenCalled();
    expect(fixture.commandClose).toHaveBeenCalledOnce();

    providerCleanup.resolve(undefined);
    await waitForAcpxOperation(() => expect(credentialClose).toHaveBeenCalledOnce());
  }, ACPX_LONG_WAIT_TEST_TIMEOUT_MS);

  it("prefetches openCommand after environment admission for non-Pi agents and closes it fail-closed if post-credential setup fails", async () => {
    const fixture = await hostFixture();
    const commandClose = vi.fn(async () => undefined);
    const openCommand = vi.fn(async () => ({
      spawn: () => {
        throw new Error("must not spawn");
      },
      close: commandClose,
    }));
    const openRuntime = vi.fn(async () => runtimePort());

    // Fail during post-credential skill materialization (missing skill bundle root)
    // after environment and lifetime admission have already succeeded.
    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "claude",
          model: "claude-sonnet-4-6",
          permissionMode: "approve-all",
          environment: { ANTHROPIC_API_KEY: "test-key" },
          runtimeContext: {
            schemaVersion: "paperclip.native.runtime-context.v1",
            aggregateDigest: "sha256:" + "a".repeat(64),
            instructions: {
              bundle: null,
              workingCopy: null,
            },
            skills: [
              {
                key: "paperclip/missing-skill",
                runtimeName: "missing-skill",
                bundle: {
                  rootPath: join(fixture.root, "nonexistent-skill-bundle"),
                  digest: "sha256:" + "b".repeat(64),
                  files: [{ path: "SKILL.md", sha256: "sha256:" + "c".repeat(64), size: 10 }],
                },
              },
            ],
            mcp: { bindingId: null, servers: [] },
          } as unknown as Parameters<typeof AcpxRuntimeHost.open>[0]["runtimeContext"],
        },
        fixture.dependencies({
          openRuntime,
          verifyInstallation: async (profile) => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(fixture.root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand,
          }),
        }),
      ),
    ).rejects.toThrow();

    expect(openCommand).toHaveBeenCalledOnce();
    expect(commandClose).toHaveBeenCalledOnce();
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it("retries retained cleanup for a delayed prefetched command lease when its first close fails", async () => {
    const fixture = await hostFixture();
    const firstCloseError = new Error("transient EBUSY during command cleanup");
    const commandClose = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(firstCloseError)
      .mockResolvedValueOnce(undefined);
    const delayedCommand = deferred<VerifiedAcpxCommandLease>();
    const openCommand = vi.fn(() => delayedCommand.promise);
    const reportRetainedCleanupFailure = vi.fn();
    const openRuntime = vi.fn(async () => runtimePort());

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "claude",
          model: "claude-sonnet-4-6",
          permissionMode: "approve-all",
          environment: { ANTHROPIC_API_KEY: "test-key" },
          runtimeContext: {
            schemaVersion: "paperclip.native.runtime-context.v1",
            aggregateDigest: "sha256:" + "a".repeat(64),
            instructions: {
              bundle: null,
              workingCopy: null,
            },
            skills: [
              {
                key: "paperclip/missing-skill",
                runtimeName: "missing-skill",
                bundle: {
                  rootPath: join(fixture.root, "nonexistent-skill-bundle"),
                  digest: "sha256:" + "b".repeat(64),
                  files: [{ path: "SKILL.md", sha256: "sha256:" + "c".repeat(64), size: 10 }],
                },
              },
            ],
            mcp: { bindingId: null, servers: [] },
          } as unknown as Parameters<typeof AcpxRuntimeHost.open>[0]["runtimeContext"],
        },
        fixture.dependencies({
          openRuntime,
          reportRetainedCleanupFailure,
          verifyInstallation: async (profile) => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(fixture.root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand,
          }),
        }),
      ),
    ).rejects.toThrow();

    expect(openCommand).toHaveBeenCalledOnce();
    expect(commandClose).not.toHaveBeenCalled();

    delayedCommand.resolve({
      spawn: () => {
        throw new Error("must not spawn");
      },
      close: commandClose,
    });

    await waitForAcpxOperation(() => expect(commandClose).toHaveBeenCalledTimes(2));
    expect(reportRetainedCleanupFailure).toHaveBeenCalledWith({
      resource: "command",
      attempt: 1,
      error: firstCloseError,
    });
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it("overlaps Antigravity openCommand with credential staging and owned configuration, closing fail-closed on configuration error", async () => {
    const fixture = await hostFixture();
    const commandClose = vi.fn(async () => undefined);
    let openCommandStarted = false;
    const openCommand = vi.fn(async () => {
      openCommandStarted = true;
      return {
        spawn: () => {
          throw new Error("must not spawn");
        },
        close: commandClose,
      };
    });
    const openRuntime = vi.fn(async () => runtimePort());
    let sawOpenCommandBeforeConfig = false;

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "antigravity",
          model: "gemini-4-neon-medium",
          permissionMode: "approve-all",
          environment: { GEMINI_API_KEY: "test-gemini-key" },
        },
        fixture.dependencies({
          openRuntime,
          verifyInstallation: async (profile) => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(fixture.root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand,
          }),
          prepareSandbox: async (sandboxInput) => {
            const sandbox = await prepareAcpxRuntimeSandbox(sandboxInput);
            return {
              ...sandbox,
              initializeOwnedConfiguration: async () => {
                sawOpenCommandBeforeConfig = openCommandStarted;
                throw new Error("antigravity_owned_config_failed");
              },
            };
          },
        }),
      ),
    ).rejects.toThrow("antigravity_owned_config_failed");

    expect(sawOpenCommandBeforeConfig).toBe(true);
    expect(openCommand).toHaveBeenCalledOnce();
    expect(commandClose).toHaveBeenCalledOnce();
    expect(openRuntime).not.toHaveBeenCalled();

    // Also prove openCommand starts before stageManagedAntigravityCredential
    // completes (failing inside credential staging with malformed OAuth JSON)
    // and closes the prefetched command lease fail-closed.
    openCommand.mockClear();
    commandClose.mockClear();
    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "antigravity",
          model: "gemini-4-neon-medium",
          permissionMode: "approve-all",
          environment: { PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: "not-valid-json" },
        },
        fixture.dependencies({
          openRuntime,
          verifyInstallation: async (profile) => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(fixture.root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand,
          }),
        }),
      ),
    ).rejects.toThrow();

    expect(openCommand).toHaveBeenCalledOnce();
    expect(commandClose).toHaveBeenCalledOnce();
    expect(openRuntime).not.toHaveBeenCalled();
  });

  it("overlaps Grok openCommand with credential staging, closes fail-closed on credential error, and enables Grok host parking", async () => {
    expect(acpxProfileSupportsHostParking("grok")).toBe(true);
    const fixture = await hostFixture();
    const commandClose = vi.fn(async () => undefined);
    const openCommand = vi.fn(async () => ({
      spawn: () => {
        throw new Error("must not spawn");
      },
      close: commandClose,
    }));
    const openRuntime = vi.fn(async () => runtimePort());

    await expect(
      AcpxRuntimeHost.open(
        {
          ...fixture.options,
          agent: "grok",
          model: "grok-4.7",
          permissionMode: "approve-all",
          environment: {},
        },
        fixture.dependencies({
          openRuntime,
          verifyInstallation: async (profile) => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(fixture.root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand,
          }),
        }),
      ),
    ).rejects.toThrow();

    expect(openCommand).toHaveBeenCalledOnce();
    expect(commandClose).toHaveBeenCalledOnce();
    expect(openRuntime).not.toHaveBeenCalled();
  });
});

// Runtime lifecycle tests exercise admission and cleanup, not kernel lease
// acquisition. Keep their credential owner deterministic: real lease staging
// uses hashed loopback ports that unrelated parallel tests can occupy. The
// credential and retained-owner integration tests still use real leases.
function credentialLeaseFixture(root: string) {
  return {
    path: join(root, "auth.json"),
    mode: "inline_json" as const,
    lifetimeFenceFds: [42, 43] as const,
    lifetimeFenceCandidates: [60_001, 60_002, 60_003] as const,
    activateLifetimeOwner: async () => undefined,
    close: vi.fn(async () => undefined),
  };
}

function urlBridge(server: AcpxRuntimePortOpenOptions["mcpServers"][number] | undefined) {
  if (!server || !("url" in server)) throw new Error("missing tool bridge");
  return server;
}

function runtimePort(
  input: {
    identity?: AcpxRuntimePort["identity"];
    getStatus?: AcpxRuntimePort["getStatus"];
    setModel?: NonNullable<AcpxRuntimePort["setModel"]>;
    startTurn?: AcpxRuntimePort["startTurn"];
    onClose?: AcpxRuntimePort["close"];
  } = {},
): AcpxRuntimePort & { close: ReturnType<typeof vi.fn> } {
  return {
    identity: input.identity ?? (async () => ({
      acpxRecordId: "record-1",
      backendSessionId: "backend-1",
      agentSessionId: "agent-1",
    })),
    getStatus:
      input.getStatus ??
      (async () => ({
        models: {
          currentModelId: "gpt-5.6-sol",
          availableModelIds: ["gpt-5.6-sol"],
        },
      })),
    ...(input.setModel ? { setModel: input.setModel } : {}),
    startTurn: vi.fn(input.startTurn ?? (() => runtimeTurn())),
    close: vi.fn(input.onClose ?? (async () => undefined)),
  };
}

function runtimeTurn(): AcpxRuntimeTurn & {
  cancel: ReturnType<typeof vi.fn>;
} {
  return {
    requestId: "turn-1",
    promptStarted: Promise.resolve(),
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta" as const, text: "done" };
      },
    },
    result: new Promise(() => undefined),
    cancel: vi.fn(async () => undefined),
    closeStream: vi.fn(async () => undefined),
  };
}

async function hostFixture() {
  const root = await mkdtemp(join(tmpdir(), "paperclip-acpx-host-"));
  temporaryDirectories.push(root);
  const runtimeDirectory = join(root, "runtime");
  const workingDirectory = join(root, "workspace");
  await Promise.all([mkdir(runtimeDirectory), mkdir(workingDirectory)]);
  const commandClose = vi.fn(async () => undefined);
  const command: VerifiedAcpxCommandLease = {
    spawn: () => {
      throw new Error("test command is not spawnable");
    },
    close: commandClose,
  };
  return {
    root,
    commandClose,
    options: {
      runtimeDirectory,
      normalizedSessionId: "normalized-session-1",
      workingDirectory,
    },
    dependencies(
      input: Pick<AcpxRuntimeHostDependencies, "openRuntime"> &
        Partial<
          Pick<AcpxRuntimeHostDependencies, "reportRetainedCleanupFailure" | "prepareSandbox" | "verifyInstallation">
        > & {
          // Opt-in only. When true, `prepareSandbox` runs the real
          // preparation once, then returns that same sandbox for every
          // later open in the test. Every other test omits this flag, so
          // the file still proves that a reopen re-prepares the sandbox.
          reuseSandbox?: boolean;
        },
    ): AcpxRuntimeHostDependencies {
      let reusedSandbox: AcpxRuntimeSandbox | null = null;
      return {
        verifyInstallation: input.verifyInstallation ?? (async (profile) =>
          ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: join(root, "package.json"),
            agentRuntimePackageJsonPath: null,
            openCommand: async () => command,
          }) satisfies VerifiedAcpxInstallation),
        openRuntime: input.openRuntime,
        // Record the skills home the instant the sandbox exists, ahead of
        // the materialize call that seals it. A test that overrides
        // `prepareSandbox` for a non-Claude agent replaces this wrapper, but
        // those agents never materialize skills, so nothing is lost.
        prepareSandbox: input.prepareSandbox ?? (async (sandboxInput) => {
          if (input.reuseSandbox && reusedSandbox) return reusedSandbox;
          const sandbox = await prepareAcpxRuntimeSandbox(sandboxInput);
          if (sandboxInput.agent === "claude") {
            materializedSkillsHomes.push(join(sandbox.agentHomeDirectory, "skills"));
          }
          if (input.reuseSandbox) reusedSandbox = sandbox;
          return sandbox;
        }),
        retainAdmissionCleanup: trackAdmissionCleanup,
        reportRetainedCleanupFailure:
          input.reportRetainedCleanupFailure ?? vi.fn(),
      };
    },
  };
}

function trackedAdmissionController(): AbortController {
  const controller = new AbortController();
  admissionControllers.push(controller);
  return controller;
}

function trackAdmissionOpening<T>(opening: Promise<T>): Promise<T> {
  trackSettledPromise(pendingAdmissionOpenings, opening);
  return opening;
}

function trackAdmissionCleanup(cleanup: Promise<void>): void {
  trackSettledPromise(pendingAdmissionCleanups, cleanup);
}

function trackSettledPromise<T>(
  pending: Set<Promise<void>>,
  promise: Promise<T>,
): void {
  const observed = promise.then(
    () => undefined,
    () => undefined,
  );
  pending.add(observed);
  void observed.finally(() => pending.delete(observed));
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}
