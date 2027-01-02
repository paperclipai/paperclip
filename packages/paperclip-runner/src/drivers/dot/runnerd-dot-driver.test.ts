import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RunnerdDotDriver, externalRunnerExitMessage, type RunnerdDotDriverOptions } from "./runnerd-dot-driver.js";
import { DOT_EXTERNAL_CODEC, DUET_EXTERNAL_CODEC, GROK_EXTERNAL_CODEC, RunnerdExternalDriver } from "../external/runnerd-external-driver.js";
import { describeRunnerdNativeSessionBackend } from "../../backends/codex-native-backend.js";
import { createNativeSessionBackend } from "../../backends/native-backend-factory.js";
import * as controlPlane from "../../control-plane/durable-prp-control-plane.js";
import { externalOperationDigest, type ExternalProviderOperation } from "../../contracts/external-provider.js";
import { buildNativeModelEnvelope, parseNativeExecutionInput, type NativeExecutionInputV6 } from "../../contracts/native-execution.js";
import { NATIVE_RUNTIME_ASSET_SCHEMA, PAPERCLIP_EXECUTION_PROMPT, PAPERCLIP_EXECUTION_PROMPT_REVISION,
  nativeRuntimePromptDigest, canonicalNativeRuntimeContextDigest } from "../../contracts/runtime-context.js";

function execution(root: string, provider: "openai_dot" | "grok_bot" | "claude_duet" = "openai_dot"): NativeExecutionInputV6 {
  const companyId = randomUUID(), agentId = randomUUID();
  const digest = "0".repeat(64);
  const context = {
    prompt: { revision: PAPERCLIP_EXECUTION_PROMPT_REVISION, text: PAPERCLIP_EXECUTION_PROMPT, digest: nativeRuntimePromptDigest() },
    instructions: { entryPath: "AGENTS.md", bundle: { schema: NATIVE_RUNTIME_ASSET_SCHEMA, digest, manifestDigest: digest, rootPath: root, fileCount: 1, totalBytes: 4 } },
    skills: [], mcp: { assignmentSetId: "none", digest, bindingId: null },
  };
  return parseNativeExecutionInput({
    schema: "paperclip.native-execution-input.v6",
    binding: { companyId, agentId, runId: randomUUID(), issueId: randomUUID(), executionWorkspaceId: randomUUID() },
    task: { identifier: "DOT-1", title: "Synthetic bridge recovery", description: null, prompt: "Read the synthetic counter.", workMode: "standard" },
    provider: { kind: provider, model: null, binding: { companyId, agentId, bindingId: randomUUID(), bindingGeneration: 1,
      acceptByUnixMs: Date.now() + 600_000, expiresAtUnixMs: Date.now() + 7_200_000 } },
    workspace: { access: "none", cwd: null, repoUrl: null, repoRef: null, branchName: null },
    session: { normalizedSessionId: randomUUID(), driverKind: `${provider}_mcp`, protocolVersion: 1, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
    executionMode: "default", planningContext: null,
    completionContract: { id: randomUUID(), sha256: "sha256:" + digest, schemaVersion: "paperclip.completion-contract.v1",
      contract: { revision: "1", objective: "Read the counter", criteria: [{ id: "objective", requirement: "Read the counter" }] } },
    runtimeContext: { ...context, aggregateDigest: canonicalNativeRuntimeContextDigest(context) }, interactionResponses: [], credentialBindings: [],
  }) as NativeExecutionInputV6;
}

it.each(["openai_dot", "grok_bot", "claude_duet"] as const)("v6 closes %s identity, workspace, model and credential fields", provider => {
  const input = execution("/synthetic/pinned-instructions", provider);
  expect(parseNativeExecutionInput(input)).toEqual(input);
  expect(buildNativeModelEnvelope(input).workspace).toBeNull();
  expect(JSON.stringify(buildNativeModelEnvelope(input))).not.toContain("/synthetic");
  for (const changed of [
    { ...input, workspace: { ...input.workspace, cwd: "/private/project" } },
    { ...input, provider: { ...input.provider, model: "a-model" } },
    { ...input, provider: { ...input.provider, apiKey: "secret" } },
    { ...input, provider: { ...input.provider, binding: { ...input.provider.binding, agentId: randomUUID() } } },
    { ...input, credentialBindings: [{ bindingId: "secret-binding", service: "openai", destination: "api.openai.com", expiresAt: null, displayName: "API" }] },
    { ...input, session: { ...input.session, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60000 } } },
  ]) expect(() => parseNativeExecutionInput(changed)).toThrow();
});

it.each(["openai_dot", "grok_bot", "claude_duet"] as const)("admits the %s descriptor without a broker or process startup", async provider => {
  const input = execution("/synthetic/pinned-instructions", provider);
  const spawnSpy = vi.spyOn(controlPlane, "spawnRunner");
  try {
    const descriptor = await describeRunnerdNativeSessionBackend(input);
    const backend = createNativeSessionBackend(input, {
      dotRunnerOptions: {
        stateDirectory: "/must-not-be-created",
        identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
          normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn", itemId: "item" },
        port: {
          dispatch: async () => { throw new Error("Descriptor must not dispatch work"); },
          settle: async () => { throw new Error("Descriptor must not settle work"); },
          attach: async () => { throw new Error("Descriptor must not attach a broker"); },
        },
      },
    });
    expect(descriptor).toEqual(await backend.descriptor());
    expect(descriptor).toMatchObject({
      kind: "runner", name: `${provider}_mcp`, version: provider === "claude_duet" ? "claude-duet-mcp-v1" : provider === "grok_bot" ? "grok-bot-mcp-v1" : "dot-mcp-v1",
      capabilities: { resume: false, steering: false, interruption: false, usage: false, dynamicTools: true, completionBoundary: "paperclip_work_session", providerTermination: "unavailable", providerTranscriptStreaming: false },
      runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" },
    });
    expect(spawnSpy).not.toHaveBeenCalled();
  } finally { spawnSpy.mockRestore(); }
});

it.each([
  { kind: "shutdown", remote: false }, { kind: "unexpected exit", remote: false },
  { kind: "shutdown", remote: true }, { kind: "unexpected exit", remote: true },
  { kind: "refused offer", remote: true },
])("classifies a real Rust $kind before the next command poll (remote=$remote)", async ({ kind, remote }) => {
  const root = await mkdtemp(join(tmpdir(), "dot-driver-exit-"));
  await writeFile(join(root, "AGENTS.md"), "Use only the synthetic counter.");
  const input = execution(root);
  let handle: controlPlane.RunnerProcessHandle | undefined;
  let exited = false;
  let exitVerified = false;
  const refusal = Object.assign(new Error("Renew Dot task updates"), { code: "configuration_incomplete" });
  const detachPort = vi.fn(async () => {});
  const spawn = controlPlane.spawnRunner;
  const spawnSpy = vi.spyOn(controlPlane, "spawnRunner").mockImplementation(options => {
    const process = spawn(options);
    // Managed monitors preserve process identity but have no OS exit status.
    handle = remote ? {
      ...process, completion: process.completion.then(result => ({ ...result, code: null })),
      ...(kind === "refused offer" ? { isExitConfirmed: () => exitVerified } : {}),
    } : process;
    void handle.completion.then(() => { exited = true; });
    return handle;
  });
  const getCommand = controlPlane.DurablePrpControlPlane.prototype.getCommand;
  const commandSpy = vi.spyOn(controlPlane.DurablePrpControlPlane.prototype, "getCommand").mockImplementation(function (this: controlPlane.DurablePrpControlPlane, id) {
    const command = getCommand.call(this, id);
    // Hold the SDK poll until the real process has exited. The authenticated
    // shutdown receipt and its ACK remain committed in the transport journal.
    if (id === "dot_shutdown" && command?.status === "completed" && !exited) return { ...command, status: "pending" };
    return command;
  });
  const driver = new RunnerdDotDriver({
    execution: input, stateDirectory: join(root, "state"),
    identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId },
    runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    port: {
      dispatch: async event => {
        if (kind === "refused offer" && event.payload.kind !== "authority_revoked") throw refusal;
        return "acknowledge";
      },
      settle: async () => {}, attach: async () => detachPort,
    },
  });
  let session: Awaited<ReturnType<typeof driver.openSession>> | undefined;
  try {
    session = await driver.openSession({ runId: input.binding.runId, normalizedSessionId: input.session.normalizedSessionId!, workingDirectory: root });
    if (kind === "shutdown") {
      await expect(session.close({ reason: "Test complete" })).resolves.toBeUndefined();
      expect(exited).toBe(true);
      expect((await handle!.completion).code).toBe(remote ? null : 0);
    } else if (kind === "refused offer") {
      void session.startTurn({ message: { role: "user", text: "Read the synthetic counter." } }).catch(() => {});
      await expect(async () => {
        for await (const _event of session!.events()) { /* wait for the refusal */ }
      }).rejects.toBe(refusal);
      await expect(session.close({ reason: "Offer was refused" })).rejects.toThrow("runner_process_termination_unconfirmed");
      expect(detachPort).not.toHaveBeenCalled();
      expect(exited).toBe(true);
      exitVerified = true;
      await expect(session.close({ reason: "Confirm previous Runner exit" })).resolves.toBeUndefined();
      expect(detachPort).toHaveBeenCalledOnce();
    } else {
      handle!.child.kill("SIGTERM");
      await handle!.completion;
      await expect(session.read!()).rejects.toThrow(
        /^dot_runner_process_exited_recovery_required: code=\S+ signal=\S+ disconnectedMs=(?:none|\d+)$/);
    }
  } finally {
    commandSpy.mockRestore(); spawnSpy.mockRestore();
    await session?.detachControllerForRestart?.();
    if (!exited) handle?.child.kill("SIGTERM");
    await handle?.completion;
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it("settles a refused Dot offer replay on the adopted Runner only after verified exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "dot-driver-refused-adoption-"));
  await writeFile(join(root, "AGENTS.md"), "Use only the synthetic counter.");
  const input = execution(root);
  const refusal = Object.assign(new Error("Renew Dot task updates"), { code: "configuration_incomplete" });
  const sawFirstOffer = Promise.withResolvers<void>();
  const sawReplay = Promise.withResolvers<void>();
  const detachPort = vi.fn(async () => {});
  let handle: controlPlane.RunnerProcessHandle | undefined;
  let controllerPort = 0;
  let adopting = false;
  const spawn = controlPlane.spawnRunner;
  const spawnSpy = vi.spyOn(controlPlane, "spawnRunner").mockImplementation(options => handle = spawn(options));
  const options: RunnerdDotDriverOptions = {
    execution: input, stateDirectory: join(root, "state"),
    identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId },
    runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    controlPlaneRegistration: async authority => {
      await authority.start(controllerPort);
      controllerPort = Number(new URL(authority.connectUrl).port);
      return { connectUrl: authority.connectUrl, release: () => authority.stop(),
        ...(adopting ? { ready: () => sawReplay.promise } : {}) };
    },
    port: {
      dispatch: async event => {
        if (event.payload.kind === "authority_revoked") return "acknowledge";
        if (adopting) {
          sawReplay.resolve();
          throw refusal;
        }
        sawFirstOffer.resolve();
        throw new Error("delivery interrupted before offer commit");
      },
      settle: async () => {},
      attach: async () => detachPort,
    },
  };
  let first: Awaited<ReturnType<RunnerdDotDriver["openSession"]>> | undefined;
  let adopted: typeof first;
  try {
    first = await new RunnerdDotDriver(options).openSession({ runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, workingDirectory: root });
    const snapshot = await first.snapshot!();
    void first.startTurn({ message: { role: "user", text: "Read the synthetic counter." } }).catch(() => {});
    await sawFirstOffer.promise;
    await first.detachControllerForRestart!();
    adopting = true;
    let exitUnconfirmed = false;
    const recoverProcess = handle!;
    const stop = vi.fn(async (signal: NodeJS.Signals) => {
      const signaled = recoverProcess.child.kill(signal);
      await recoverProcess.completion;
      return signaled;
    });
    const recovered = await new RunnerdDotDriver({ ...options, adoptExistingRunner: {
      pid: recoverProcess.child.pid!, processGroupId: recoverProcess.processGroupId ?? null,
      startedAt: recoverProcess.startedAt ?? null, signal: stop,
      isAlive: () => {
        if (exitUnconfirmed) throw new Error("Exit probe timed out");
        return recoverProcess.child.exitCode === null && !recoverProcess.child.signalCode;
      },
    } }).recoverSession(snapshot, { signal: new AbortController().signal });
    expect(recovered.recovered).toBe(true);
    adopted = recovered.session!;
    await expect(async () => {
      for await (const _event of adopted!.events()) { /* wait for the refusal */ }
    }).rejects.toBe(refusal);
    exitUnconfirmed = true;
    await expect(adopted.close({ reason: "Offer was refused" })).rejects.toThrow("Exit probe timed out");
    expect(detachPort).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    exitUnconfirmed = false;
    await expect(adopted.close({ reason: "Confirm previous Runner exit" })).resolves.toBeUndefined();
    await adopted.close({ reason: "Close the settled session again" });
    expect(stop).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(detachPort).toHaveBeenCalledTimes(2);
    expect(spawnSpy).toHaveBeenCalledOnce();
  } finally {
    spawnSpy.mockRestore();
    await adopted?.detachControllerForRestart?.();
    await first?.detachControllerForRestart?.();
    if (handle?.child.exitCode === null && !handle.child.signalCode) handle.child.kill("SIGTERM");
    await handle?.completion;
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it.each<{
  launch: string;
  provider: "openai_dot" | "grok_bot" | "claude_duet";
  catalogChange?: "description" | "schema" | "removal";
}>([
  { launch: "local", provider: "openai_dot" },
  { launch: "local pending finish", provider: "openai_dot" },
  { launch: "custom local directory", provider: "openai_dot" },
  { launch: "external launcher", provider: "openai_dot", catalogChange: "description" },
  { launch: "external launcher", provider: "openai_dot", catalogChange: "schema" },
  { launch: "dot legacy external launcher", provider: "openai_dot", catalogChange: "description" },
  { launch: "external launcher empty controller", provider: "openai_dot" },
  { launch: "grok external launcher", provider: "grok_bot", catalogChange: "description" },
  { launch: "grok legacy external launcher", provider: "grok_bot", catalogChange: "description" },
  { launch: "grok legacy external launcher", provider: "grok_bot", catalogChange: "removal" },
  { launch: "duet external launcher", provider: "claude_duet" },
  { launch: "duet legacy external launcher", provider: "claude_duet" },
  { launch: "duet external launcher empty controller", provider: "claude_duet" },
])("replays the $launch Rust bridge with catalog change $catalogChange", async ({ launch, provider, catalogChange }) => {
  const root = await mkdtemp(join(tmpdir(), "dot-driver-recovery-"));
  await writeFile(join(root, "AGENTS.md"), "Use only the synthetic counter.");
  const input = execution(root, provider);
  const codec = { openai_dot: DOT_EXTERNAL_CODEC, grok_bot: GROK_EXTERNAL_CODEC, claude_duet: DUET_EXTERNAL_CODEC }[provider];
  let send: ((op: ExternalProviderOperation) => Promise<void>) | undefined;
  let spawned: { pid: number; processGroupId: number | null; startedAt: string } | undefined;
  let calls = 0;
  const settlements = new Map<string, unknown>();
  const dispatches: Array<Parameters<RunnerdDotDriverOptions["port"]["dispatch"]>[0]> = [];
  let controllerPort = 0;
  const emptyController = launch.endsWith("empty controller");
  const legacy = launch.includes("legacy");
  const pendingFinish = launch === "local pending finish";
  const firstCompletion = vi.fn(() => new Promise<string>(() => {}));
  const recoveredCompletion = vi.fn(async () => "Completion accepted");
  const currentDescription = "Read the current synthetic counter.";
  const counterTool = {
    name: "synthetic_counter",
    description: catalogChange ? "Read a synthetic counter." : currentDescription,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
  let checkpoint: controlPlane.DurablePrpCheckpoint | undefined;
  const options: RunnerdDotDriverOptions = {
    execution: input, stateDirectory: join(root, "state"),
    identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId },
    runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    onSpawn: async process => { spawned = process; },
    controlPlaneRegistration: async authority => {
      if (emptyController) {
        authority.setCheckpointPersistence(async saved => { checkpoint = controlPlane.decodeDurablePrpCheckpoint(new Map(saved.records)); });
        await authority.flushCheckpoint();
      }
      await authority.start(controllerPort);
      controllerPort = Number(new URL(authority.connectUrl).port);
      return { connectUrl: authority.connectUrl, release: () => authority.stop() };
    },
    dynamicTools: [counterTool],
    dynamicToolHandler: async () => ({ count: ++calls }),
    ...(pendingFinish ? { completionFeedback: firstCompletion } : {}),
    port: { dispatch: async event => { dispatches.push(event); return "acknowledge" as const; }, settle: async event => { settlements.set(String(event.payload.requestId), event.payload.outcome); },
      attach: async callback => { send = callback; return async () => { send = undefined; }; } },
  };
  const runnerState = launch === "local" || pendingFinish ? join(root, "state/runner") : join(root, "external-runtime/runner");
  let providerReads = 0;
  if (launch === "custom local directory") options.runnerStateDirectory = runnerState;
  if (launch.includes("external launcher")) {
    await mkdir(runnerState, { recursive: true });
    options.runnerStateDirectory = runnerState;
    options.readProviderState = async () => {
      providerReads++;
      try { return JSON.parse(await readFile(join(runnerState, "dot-provider-state.json"), "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    };
    options.runnerProcessLauncher = spec => {
      if (emptyController) expect(Object.keys(JSON.parse(checkpoint!.records.get("header")!).state.tickets)).toHaveLength(1);
      expect(spec.environment).not.toHaveProperty("OPENAI_API_KEY");
      expect(spec.args).toContain(runnerState);
      const child = spawn(spec.command, [...spec.args], { cwd: runnerState, env: spec.environment, stdio: "ignore" });
      const startedAt = new Date().toISOString();
      spawned = { pid: child.pid!, processGroupId: null, startedAt };
      return { child, startedAt, completion: new Promise((resolve, reject) => {
        child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal, stdout: "", stderr: "" }));
      }) };
    };
  }
  const driver = legacy
    ? new RunnerdExternalDriver(options, { ...codec, combinedStartup: false })
    : new RunnerdDotDriver(options);
  let session: Awaited<ReturnType<typeof driver.openSession>> | undefined;
  const operation = (action: ExternalProviderOperation["action"], args: Record<string, unknown>): ExternalProviderOperation => ({
    requestId: randomUUID(), bindingId: input.provider.binding.bindingId, bindingGeneration: 1, runId: input.binding.runId,
    normalizedSessionId: input.session.normalizedSessionId!, turnId: options.identity.turnId, assignmentRevision: 1,
    action, input: args, digest: externalOperationDigest(action, args),
  });
  const commandSpy = vi.spyOn(controlPlane.DurablePrpControlPlane.prototype, "queueCommand");
  const startupCommands = () => commandSpy.mock.calls.filter(([type]) => ["run.prepare", "session.open", "run.attach"].includes(type));
  try {
    session = await driver.openSession({ runId: input.binding.runId, normalizedSessionId: input.session.normalizedSessionId!, workingDirectory: root });
    const initialStartup = startupCommands();
    expect(initialStartup.map(([type, , commandId]) => [type, commandId])).toEqual(legacy
      ? [["run.prepare", "dot_prepare"], ["session.open", "dot_open"]]
      : [["run.attach", "dot_attach"]]);
    expect(initialStartup[0]?.[1]).toMatchObject({
      authorizedTools: { operations: expect.arrayContaining([
        expect.objectContaining({ operationId: counterTool.name, description: counterTool.description }),
      ]) },
    });
    const prompt = `${"Earlier conversation context. ".repeat(300)}
Authorization: Bearer synthetic-provider-secret
Current request: Read the synthetic counter.`;
    await session.startTurn({ message: { role: "user", text: prompt } });
    await vi.waitFor(() => expect(dispatches).toHaveLength(1));
    const offer = dispatches[0]!;
    expect(offer.payload.binding).toEqual({
      companyId: input.binding.companyId, agentId: input.binding.agentId, bindingId: input.provider.binding.bindingId,
      bindingGeneration: 1, runId: options.identity.runId, normalizedSessionId: options.identity.normalizedSessionId,
      turnId: options.identity.turnId, assignmentRevision: 1,
    });
    const offeredText = String(offer.payload.text);
    expect(offeredText.endsWith("Authorization: Bearer [REDACTED]\nCurrent request: Read the synthetic counter.")).toBe(true);
    expect(offeredText).not.toContain("synthetic-provider-secret");
    if (input.provider.kind === "claude_duet") {
      const instructions = String(offer.payload.instructions);
      expect(instructions).toContain("Use only the synthetic counter.");
      expect(instructions).toContain("paperclip_duet_tool");
      expect(instructions).toContain("paperclip_duet_finish");
      expect(instructions).not.toMatch(/call_api|connections_search|search_skills|schedule_timer|paperclip_dot_/);
    }
    await send!(operation("accept", {}));
    const call = operation("tool", { name: "synthetic_counter", arguments: {} });
    await send!(call);
    await vi.waitFor(() => expect(settlements.get(call.requestId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
    if (input.provider.kind !== "openai_dot") {
      const renewal = operation("renew", { expiresAtUnixMs: Date.now() + 3600000 });
      await send!(renewal);
      await vi.waitFor(() => expect(settlements.get(renewal.requestId)).toMatchObject({ status: "renewed" }), { timeout: 10000 });
    }
    const finish = operation("tool", { name: "paperclip_finish", arguments: {
      schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Read the counter",
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [] }], remainingWork: [] },
      evidence: [], verification: [], attentionRequests: [], artifacts: [],
    } });
    if (pendingFinish) {
      await send!(finish);
      await vi.waitFor(() => expect(firstCompletion).toHaveBeenCalledOnce(), { timeout: 10000 });
      expect(settlements.has(finish.requestId)).toBe(false);
    }
    const readsBeforeProbe = providerReads;
    if (input.provider.kind === "grok_bot") {
      await vi.waitFor(() => expect(session?.checkProtocolIntegrityIfIdle?.()).toBe(true));
      expect(providerReads).toBe(readsBeforeProbe);
    }
    const snapshot = await session.snapshot();
    expect(snapshot).toMatchObject({ providerSessionId: null, activeTurnId: options.identity.turnId, providerRecoveryPolicy: "same_session_only" });
    await session.detachControllerForRestart!();
    if (input.provider.kind === "grok_bot") {
      expect(providerReads).toBe(readsBeforeProbe + 1);
      expect(session.checkProtocolIntegrityIfIdle?.()).toBe(false);
    }
    if (emptyController) {
      await rm(options.stateDirectory, { recursive: true });
      checkpoint!.restoreSessionDirectory(options.stateDirectory);
    }
    const updatedCounterTool = {
      ...counterTool,
      description: currentDescription,
      inputSchema: catalogChange === "schema"
        ? { ...counterTool.inputSchema, properties: { detailed: { type: "boolean" } } }
        : counterTool.inputSchema,
    };
    const recoveredDriver = new RunnerdDotDriver({ ...options,
      dynamicTools: catalogChange === "removal" ? [] : [updatedCounterTool],
      ...(pendingFinish ? { completionFeedback: recoveredCompletion } : {}),
      ...(emptyController ? { runnerBinary: join(root, "unavailable-old-runner"),
        runnerArtifact: { version: checkpoint!.runnerVersion, digest: checkpoint!.runnerDigest } } : {}),
      adoptExistingRunner: { ...spawned!, isAlive: () => true } });
    const recovery = recoveredDriver.recoverSession(snapshot, { signal: new AbortController().signal });
    if (catalogChange === "schema" || catalogChange === "removal") {
      await expect(recovery).rejects.toThrow("Durable PRP command replay conflicts with persisted state.");
      expect(dispatches).toEqual([offer]);
      expect(calls).toBe(1);
      return;
    }
    const recovered = await recovery;
    expect(recovered.recovered).toBe(true);
    session = recovered.session!;
    expect(startupCommands()).toEqual([...initialStartup, ...initialStartup]);
    if (pendingFinish) {
      expect(options.recoverSemanticToolInput).toBeUndefined();
      await vi.waitFor(() => expect(settlements.get(finish.requestId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
      expect(recoveredCompletion).toHaveBeenCalledOnce();
      expect(firstCompletion).toHaveBeenCalledOnce();
    }
    await send!(call);
    expect(calls).toBe(1);
    expect(dispatches).toEqual([offer]);
    await session.interrupt!({ reason: "Synthetic test complete" });
    await vi.waitFor(() => expect(dispatches).toHaveLength(2));
    const revocation = dispatches[1]!;
    expect(revocation.payload).toEqual({
      binding: offer.payload.binding, kind: "authority_revoked", externalStopConfirmed: false,
    });
    expect(revocation.sourceEventId).not.toBe(offer.sourceEventId);
    await session.close({ reason: "Synthetic test complete" });
    await rm(join(runnerState, "dot-provider-state.json"));
    expect(await recoveredDriver.recoverSession(snapshot, { signal: new AbortController().signal })).toMatchObject({
      recovered: false, reason: `${codec.displayName} bridge checkpoint missing; external work requires reconciliation`,
    });
    expect(startupCommands()).toEqual([...initialStartup, ...initialStartup]);
    expect(dispatches).toEqual([offer, revocation]);
    expect(calls).toBe(1);
  } finally {
    commandSpy.mockRestore();
    await session?.close({ reason: "Test cleanup", force: true }).catch(() => {});
    if (spawned) { try { process.kill(spawned.pid, "SIGTERM"); } catch {} }
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it.each(["grok_bot", "claude_duet"] as const)("rejects a mismatched %s driver before any provider state is attached", provider => {
  const input = execution("/synthetic/pinned-instructions", provider);
  expect(() => parseNativeExecutionInput({ ...input, session: { ...input.session, driverKind: "openai_dot_mcp" } })).toThrow();
  expect(() => parseNativeExecutionInput({ ...input, provider: { ...input.provider, kind: "unsupported_bot" } })).toThrow();
});

describe("external Runner failure diagnostics", () => {
  it.each([
    ["active connection lease expired; durable state is preserved", "lease_expired_requires_bootstrap"],
    ["runner_remote_process_exited lifecycle=running recoverableFailure=transport_reconnect_grace_exceeded", "transport_reconnect_grace_exceeded"],
    ["transport reconnect deadline elapsed; durable state is preserved", "transport_reconnect_deadline_exceeded"],
  ])("preserves the bounded failure reason from %s", (stderr, reason) => {
    expect(externalRunnerExitMessage({ code: null, signal: null, stdout: "", stderr }))
      .toContain(`reason=${reason}`);
  });
  it("does not disclose raw diagnostics or transport credentials", () => {
    const stderr = "Bearer qualification-secret https://private.example/path?ticket=qualification-secret UNKNOWN_REASON";
    expect(externalRunnerExitMessage({ code: null, signal: null, stdout: "", stderr }))
      .toBe("dot_runner_process_exited_recovery_required: code=null signal=null");
    const recognized = externalRunnerExitMessage({ code: null, signal: null, stdout: "", stderr: `connection lease expired ${stderr}` });
    expect(recognized).toContain("reason=lease_expired_requires_bootstrap");
    expect(recognized).not.toContain("qualification-secret");
    expect(recognized).not.toContain("private.example");
  });
});
