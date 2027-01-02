import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { RunnerdMuseDriver, type RunnerdMuseDriverOptions } from "./runnerd-muse-driver.js";
import { MUSE_EXTERNAL_CODEC, RunnerdExternalDriver } from "../external/runnerd-external-driver.js";
import { describeRunnerdNativeSessionBackend } from "../../backends/codex-native-backend.js";
import { createNativeSessionBackend } from "../../backends/native-backend-factory.js";
import * as controlPlane from "../../control-plane/durable-prp-control-plane.js";
import { externalOperationDigest, type ExternalProviderOperation } from "../../contracts/external-provider.js";
import { buildNativeModelEnvelope, parseNativeExecutionInput, type NativeExecutionInputV8 } from "../../contracts/native-execution.js";
import { NATIVE_RUNTIME_ASSET_SCHEMA, PAPERCLIP_EXECUTION_PROMPT, PAPERCLIP_EXECUTION_PROMPT_REVISION,
  nativeRuntimePromptDigest, canonicalNativeRuntimeContextDigest } from "../../contracts/runtime-context.js";

import { HarnessDriverBackend } from "../../backends/harness-driver-backend.js";
import { executeNativeSession } from "../../native-session-runtime.js";
import type { NativeSession } from "../../contracts/native-session-backend.js";
import type { ControlPlanePort } from "../../contracts/control-plane-port.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { digestPaperclipSemanticContent } from "../../semantic-tools/receipts.js";
function execution(root: string): NativeExecutionInputV8 {
  const companyId = randomUUID(), agentId = randomUUID();
  const digest = "0".repeat(64);
  const context = {
    prompt: { revision: PAPERCLIP_EXECUTION_PROMPT_REVISION, text: PAPERCLIP_EXECUTION_PROMPT, digest: nativeRuntimePromptDigest() },
    instructions: { entryPath: "AGENTS.md", bundle: { schema: NATIVE_RUNTIME_ASSET_SCHEMA, digest, manifestDigest: digest, rootPath: root, fileCount: 1, totalBytes: 4 } },
    skills: [], mcp: { assignmentSetId: "none", digest, bindingId: null },
  };
  return parseNativeExecutionInput({
    schema: "paperclip.native-execution-input.v8",
    binding: { companyId, agentId, runId: randomUUID(), issueId: randomUUID(), executionWorkspaceId: randomUUID() },
    task: { identifier: "DOT-1", title: "Synthetic bridge recovery", description: null, prompt: "Read the synthetic counter.", workMode: "standard" },
    provider: { kind: "muse", model: null, bridgeRevision: "muse-v1", binding: { companyId, agentId, bindingId: randomUUID(), bindingGeneration: 1,
      acceptByUnixMs: Date.now() + 600_000, expiresAtUnixMs: Date.now() + 7_200_000 } },
    workspace: { access: "none", cwd: null, repoUrl: null, repoRef: null, branchName: null },
    session: { normalizedSessionId: randomUUID(), driverKind: "muse_external", protocolVersion: 1, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
    executionMode: "default", planningContext: null,
    completionContract: { id: randomUUID(), sha256: "sha256:" + digest, schemaVersion: "paperclip.completion-contract.v1",
      contract: { revision: "1", objective: "Read the counter", criteria: [{ id: "objective", requirement: "Read the counter" }] } },
    runtimeContext: { ...context, aggregateDigest: canonicalNativeRuntimeContextDigest(context) }, interactionResponses: [], credentialBindings: [],
  }) as NativeExecutionInputV8;
}

it("v8 closes Muse authority, workspace, credentials and bridge revision", () => {
  const input = execution("/synthetic/pinned-instructions");
  expect(buildNativeModelEnvelope(input).workspace).toBeNull();
  for (const changed of [
    { ...input, schema: "paperclip.native-execution-input.v7" },
    { ...input, homeMode: "preconfigured" },
    { ...input, provider: { ...input.provider, bridgeRevision: "dot-mcp-v1" } },
    { ...input, session: { ...input.session, driverKind: "openai_dot_mcp" } },
    { ...input, workspace: { ...input.workspace, cwd: "/private/project" } },
    { ...input, provider: { ...input.provider, model: "a-model" } },
    { ...input, credentialBindings: [{ bindingId: "secret-binding", service: "muse", destination: "api.example.com", expiresAt: null, displayName: "API" }] },
  ]) expect(() => parseNativeExecutionInput(changed)).toThrow();
});
it("describes Muse without allocating a broker or process", async () => {
  const input = execution("/synthetic/pinned-instructions");
  const spawnSpy = vi.spyOn(controlPlane, "spawnRunner");
  try {
    const backend = createNativeSessionBackend(input, { museRunnerOptions: {
      stateDirectory: "/must-not-be-created", identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
        normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn", itemId: "item" },
      port: { dispatch: async () => "acknowledge" as const, settle: async () => {}, inputAvailable: async () => {}, attach: async () => async () => {} },
    } });
    const descriptor = await describeRunnerdNativeSessionBackend(input);
    expect(descriptor).toEqual(await backend.descriptor());
    expect(descriptor).toMatchObject({ name: "muse_external", version: "muse-v1", capabilities: { runtimeRequestResolution: true, runtimeRequestHandoff: true, usage: false } });
    expect(spawnSpy).not.toHaveBeenCalled();
  } finally { spawnSpy.mockRestore(); }
});
it.each(["combined", "legacy"])("uses the native request, exact question command ID and durable answer receipt across controller recovery (%s startup)", async startupMode => {
  const root = await mkdtemp(join(tmpdir(), "muse-driver-input-"));
  await writeFile(join(root, "AGENTS.md"), "Use only first-party tools.");
  const input = execution(root);
  let send: ((operation: ExternalProviderOperation) => Promise<void>) | undefined;
  let spawned: { pid: number; processGroupId: number | null; startedAt: string } | undefined;
  const deliveries: Array<{ sourceEventId: string; payload: Record<string, unknown> }> = [];
  const settlements: Array<{ requestId: string; outcome: unknown }> = [];
  let controllerPort = 0;
  const options: RunnerdMuseDriverOptions = {
    execution: input, stateDirectory: join(root, "state"), runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId },
    onSpawn: async process => { spawned = process; },
    controlPlaneRegistration: async authority => { await authority.start(controllerPort); controllerPort = Number(new URL(authority.connectUrl).port);
      return { connectUrl: authority.connectUrl, release: () => authority.stop() }; },
    port: { dispatch: async () => "acknowledge" as const, settle: async event => { settlements.push({ requestId: String(event.payload.requestId), outcome: event.payload.outcome }); },
      inputAvailable: async event => { deliveries.push(event); }, attach: async callback => { send = callback; return async () => { send = undefined; }; } },
  };
  const operation = (action: ExternalProviderOperation["action"], args: Record<string, unknown>): ExternalProviderOperation => ({
    requestId: randomUUID(), bindingId: input.provider.binding.bindingId, bindingGeneration: 1, runId: input.binding.runId,
    normalizedSessionId: input.session.normalizedSessionId!, turnId: options.identity.turnId, assignmentRevision: 1,
    action, input: args, digest: externalOperationDigest(action, args),
  });
  const commandSpy = vi.spyOn(controlPlane.DurablePrpControlPlane.prototype, "queueCommand");
  let driver = startupMode === "legacy"
    ? new RunnerdExternalDriver(options, { ...MUSE_EXTERNAL_CODEC, combinedStartup: false })
    : new RunnerdMuseDriver(options);
  let session = await driver.openSession({ runId: input.binding.runId, normalizedSessionId: input.session.normalizedSessionId!, workingDirectory: root });
  try {
    const startup = () => commandSpy.mock.calls.filter(([type]) => ["run.prepare", "session.open", "run.attach"].includes(type));
    const initial = startup();
    expect(initial.map(([type, , id]) => [type, id])).toEqual(startupMode === "legacy"
      ? [["run.prepare", "muse_prepare"], ["session.open", "muse_open"]]
      : [["run.attach", "muse_attach"]]);
    const prepared = initial[0];
    expect(prepared?.[1]).not.toHaveProperty("paperclipNextAuthority");
    expect(prepared?.[1]).toMatchObject({ provider: { kind: "muse", bindingId: input.provider.binding.bindingId } });
    expect(JSON.stringify(prepared?.[1])).not.toContain("connections_search");
    expect(JSON.stringify(prepared?.[1])).not.toContain("search_api");
    await session.startTurn({ message: { role: "user", text: "Read the selected environment." } });
    await send!(operation("accept", {}));
    const requestId = "original-native-question";
    const questionSet = { schema: "paperclip.question_set.v1", questions: [{ id: "environment", prompt: "Which environment?", required: true,
      answerMode: "single_select", options: [{ id: "test", label: "Test" }, { id: "prod", label: "Production" }] }] };
    await send!(operation("request_user_input", { requestId, questionSet }));
    await vi.waitFor(() => expect(session.pendingRuntimeRequests!()).toMatchObject([{ requestId, turnId: options.identity.turnId, input: questionSet }]), { timeout: 10000 });
    const handoff = { requestId, turnId: options.identity.turnId, reason: "durable_handoff" as const, signal: new AbortController().signal };
    expect(session.handoffRuntimeRequest!(handoff).result).toBe("handed_off");
    expect(session.handoffRuntimeRequest!({ ...handoff, turnId: "other-turn" }).result).toBe("already_settled");
    expect(session.handoffRuntimeRequest!({ ...handoff, signal: AbortSignal.abort() }).result).toBe("already_settled");
    const waitingSnapshot = await session.snapshot();
    await session.detachControllerForRestart!();
    driver = new RunnerdMuseDriver({ ...options, adoptExistingRunner: { ...spawned!, isAlive: () => true } });
    const waitingRecovery = await driver.recoverSession(waitingSnapshot, { signal: new AbortController().signal });
    expect(waitingRecovery.recovered).toBe(true);
    session = waitingRecovery.session!;
    expect(startup()).toEqual([...initial, ...initial]);
    expect(session.pendingRuntimeRequests!()).toMatchObject([{ requestId }]);
    expect(session.handoffRuntimeRequest!(handoff).result).toBe("handed_off");
    await expect(session.resolveRuntimeRequest!({ commandId: "invalid_question_answer", requestId, turnId: options.identity.turnId,
      resolution: { action: "submit", response: { schema: "paperclip.question_response.v1", answers: { environment: { selectedOptionIds: ["missing-option"] } } } } })).rejects.toThrow();
    expect(session.handoffRuntimeRequest!(handoff).result).toBe("handed_off");
    const response = { schema: "paperclip.question_response.v1" as const, answers: { environment: { selectedOptionIds: ["test"] } } };
    const commandId = "question_" + randomUUID();
    await session.resolveRuntimeRequest!({ commandId, requestId, turnId: options.identity.turnId, resolution: { action: "submit", response } });
    expect(commandSpy).toHaveBeenCalledWith("request.resolve", { requestId, response }, commandId, true);
    await vi.waitFor(() => expect(deliveries).toHaveLength(1), { timeout: 10000 });
    const inputDigest = digestPaperclipSemanticContent({ requestId, turnId: options.identity.turnId, response });
    expect(deliveries[0]!.payload).toMatchObject({ requestId, turnId: options.identity.turnId, response, inputDigest });
    expect(session.pendingRuntimeRequests!()).toEqual([]);
    expect(session.handoffRuntimeRequest!(handoff).result).toBe("already_settled");
    expect(await session.read!()).toMatchObject({ unconsumedInputs: 1 });
    const snapshot = await session.snapshot();
    await session.detachControllerForRestart!();
    driver = new RunnerdMuseDriver({ ...options, adoptExistingRunner: { ...spawned!, isAlive: () => true } });
    const recovered = await driver.recoverSession(snapshot, { signal: new AbortController().signal });
    expect(recovered.recovered).toBe(true);
    session = recovered.session!;
    expect(startup()).toEqual([...initial, ...initial, ...initial]);
    expect(await session.read!()).toMatchObject({ unconsumedInputs: 1 });
    const consume = operation("consume_input", { requestId, inputDigest });
    await send!(consume);
    const consumeReceipts = () => settlements.filter(item => item.requestId === consume.requestId);
    await vi.waitFor(() => expect(consumeReceipts()).toMatchObject([
      { outcome: { status: "consumed", requestId, inputDigest } },
    ]), { timeout: 10000 });
    expect(await session.read!()).toMatchObject({ unconsumedInputs: 0 });
    // Replaying the durable command after a lost reply must not emit another settlement.
    await send!(consume);
    expect(await session.read!()).toMatchObject({ unconsumedInputs: 0 });
    expect(consumeReceipts()).toHaveLength(1);
    expect(deliveries).toHaveLength(1);
    const checkpoint = JSON.parse(await readFile(join(root, "state/runner/muse-provider-state.json"), "utf8"));
    expect(checkpoint.operations[consume.requestId].outcome).toEqual(consumeReceipts()[0]!.outcome);
    expect(checkpoint).toMatchObject({ schema: "paperclip.runner.muse-provider-state.v1", runtimeInputs: { [requestId]: { consumed: true, inputDigest } } });
  } finally {
    commandSpy.mockRestore();
    await session.close({ reason: "Test cleanup", force: true }).catch(() => {});
    if (spawned) { try { process.kill(spawned.pid, "SIGTERM"); } catch {} }
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it("bounds default Muse question answer command IDs at the native queue boundary and across recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "muse-question-command-id-"));
  await writeFile(join(root, "AGENTS.md"), "Use only first-party tools.");
  const input = execution(root);
  let send: ((operation: ExternalProviderOperation) => Promise<void>) | undefined;
  let spawned: { pid: number; processGroupId: number | null; startedAt: string } | undefined;
  let controllerPort = 0;
  const deliveries: Array<{ sourceEventId: string; payload: Record<string, unknown> }> = [];
  const settlements = new Map<string, unknown>();
  const options: RunnerdMuseDriverOptions = {
    execution: input, stateDirectory: join(root, "state"), runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId },
    onSpawn: async process => { spawned = process; },
    controlPlaneRegistration: async authority => { await authority.start(controllerPort); controllerPort = Number(new URL(authority.connectUrl).port);
      return { connectUrl: authority.connectUrl, release: () => authority.stop() }; },
    port: { dispatch: async () => "acknowledge" as const, settle: async event => { settlements.set(String(event.payload.requestId), event.payload.outcome); },
      inputAvailable: async event => { deliveries.push(event); }, attach: async callback => { send = callback; return async () => { send = undefined; }; } },
  };
  const operation = (action: ExternalProviderOperation["action"], args: Record<string, unknown>): ExternalProviderOperation => ({
    requestId: randomUUID(), bindingId: input.provider.binding.bindingId, bindingGeneration: 1, runId: input.binding.runId,
    normalizedSessionId: input.session.normalizedSessionId!, turnId: options.identity.turnId, assignmentRevision: 1,
    action, input: args, digest: externalOperationDigest(action, args),
  });
  const questionSet = { schema: "paperclip.question_set.v1", questions: [{ id: "environment", prompt: "Which environment?", required: true,
    answerMode: "single_select", options: [{ id: "test", label: "Test" }] }] };
  const response = { schema: "paperclip.question_response.v1" as const, answers: { environment: { selectedOptionIds: ["test"] } } };
  const commandSpy = vi.spyOn(controlPlane.DurablePrpControlPlane.prototype, "queueCommand");
  let driver = new RunnerdMuseDriver(options);
  let session = await driver.openSession({ runId: input.binding.runId, normalizedSessionId: input.session.normalizedSessionId!, workingDirectory: root });
  try {
    await session.startTurn({ message: { role: "user", text: "Answer boundary questions." } });
    await send!(operation("accept", {}));
    const longId = "q".repeat(160);
    const requestIds = ["q".repeat(147), "q".repeat(148), longId, "q".repeat(159) + "z",
      createHash("sha256").update(longId).digest("hex")];
    const commandIds: string[] = [];
    for (const [index, requestId] of requestIds.entries()) {
      await send!(operation("request_user_input", { requestId, questionSet }));
      await vi.waitFor(() => expect(session.pendingRuntimeRequests!()).toMatchObject([{ requestId, input: questionSet }]), { timeout: 10000 });
      if (index === 0) {
        await expect(session.resolveRuntimeRequest!({ commandId: "x".repeat(161), requestId, turnId: options.identity.turnId,
          resolution: { action: "submit", response } })).rejects.toThrow("Durable PRP command is invalid.");
        expect(deliveries).toHaveLength(0);
        expect(session.pendingRuntimeRequests!()).toMatchObject([{ requestId }]);
      }
      await session.resolveRuntimeRequest!({ requestId, turnId: options.identity.turnId, resolution: { action: "submit", response } });
      const queued = commandSpy.mock.calls.filter(call => call[0] === "request.resolve"
        && call[1]?.requestId === requestId && call[2] !== "x".repeat(161)).at(-1)!;
      expect(queued).toBeDefined();
      expect(queued[1]).toEqual({ requestId, response });
      expect(queued[3]).toBe(true);
      const commandId = queued[2]!;
      expect(commandId.length).toBeLessThanOrEqual(160);
      expect(commandId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
      if (requestId.length <= 147) expect(commandId).toBe(`muse_resolve_${requestId}`);
      else { expect(commandId).toMatch(/^muse_resolve_\.[a-f0-9]{64}$/); expect(commandId).toHaveLength(78); }
      commandIds.push(commandId);
      await vi.waitFor(() => expect(deliveries).toHaveLength(index + 1), { timeout: 10000 });
      const inputDigest = digestPaperclipSemanticContent({ requestId, turnId: options.identity.turnId, response });
      expect(deliveries[index]!.payload).toMatchObject({ requestId, turnId: options.identity.turnId, response, inputDigest });
      expect(session.pendingRuntimeRequests!()).toEqual([]);
      const snapshot = await session.snapshot();
      await session.detachControllerForRestart!();
      driver = new RunnerdMuseDriver({ ...options, adoptExistingRunner: { ...spawned!, isAlive: () => true } });
      const recovered = await driver.recoverSession(snapshot, { signal: new AbortController().signal });
      expect(recovered.recovered).toBe(true);
      session = recovered.session!;
      await session.resolveRuntimeRequest!({ requestId, turnId: options.identity.turnId, resolution: { action: "submit", response } });
      const replayed = commandSpy.mock.calls.filter(call => call[0] === "request.resolve"
        && call[1]?.requestId === requestId && call[2] !== "x".repeat(161)).at(-1)!;
      expect(replayed).toEqual(["request.resolve", { requestId, response }, commandId, true]);
      expect(await session.read!()).toMatchObject({ unconsumedInputs: 1 });
      expect(deliveries).toHaveLength(index + 1);
      const consume = operation("consume_input", { requestId, inputDigest });
      await send!(consume);
      await vi.waitFor(() => expect(settlements.get(consume.requestId)).toMatchObject({ status: "consumed", requestId, inputDigest }), { timeout: 10000 });
      expect(await session.read!()).toMatchObject({ unconsumedInputs: 0 });
      const checkpoint = JSON.parse(await readFile(join(root, "state/runner/muse-provider-state.json"), "utf8"));
      expect(checkpoint.runtimeInputs[requestId]).toMatchObject({ consumed: true, inputDigest });
    }
    expect(new Set(commandIds).size).toBe(requestIds.length);
  } finally {
    commandSpy.mockRestore();
    await session.close({ reason: "Test cleanup", force: true }).catch(() => {});
    if (spawned) { try { process.kill(spawned.pid, "SIGTERM"); } catch {} }
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it("submits the same native completion after controller replacement with a settled Muse finish", async () => {
  const root = await mkdtemp(join(tmpdir(), "muse-driver-finish-recovery-"));
  await writeFile(join(root, "AGENTS.md"), "Use only first-party tools.");
  const input = execution(root);
  const identity = { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
    normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId };
  const result = { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Recovered the stored answer.",
    completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [] }], remainingWork: [] },
    evidence: [], verification: [], attentionRequests: [], artifacts: [] };
  let send: ((operation: ExternalProviderOperation) => Promise<void>) | undefined;
  let spawned: { pid: number; processGroupId: number | null; startedAt: string } | undefined;
  let controllerPort = 0;
  let session: NativeSession | undefined;
  let dispatchCount = 0;
  let checkpoint: Parameters<NonNullable<ControlPlanePort["checkpointSession"]>>[0] | undefined;
  const settlements = new Map<string, unknown>();
  const events = new Map<string, PrpEvent>();
  const publish = vi.fn<ControlPlanePort["completeRun"]>();
  const originalCompletion = Promise.withResolvers<Parameters<ControlPlanePort["completeRun"]>[0]>();
  const originalAbort = new AbortController();
  const runnerOptions: RunnerdMuseDriverOptions = {
    execution: input, stateDirectory: join(root, "state"), identity,
    runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    onSpawn: async process => { spawned = process; },
    controlPlaneRegistration: async authority => {
      await authority.start(controllerPort);
      controllerPort = Number(new URL(authority.connectUrl).port);
      return { connectUrl: authority.connectUrl, release: () => authority.stop() };
    },
    port: { dispatch: async () => { dispatchCount += 1; return "acknowledge" as const; }, inputAvailable: async () => {},
      settle: async event => { settlements.set(String(event.payload.requestId), event.payload.outcome); },
      attach: async callback => { send = callback; return async () => { send = undefined; }; } },
  };
  const port: ControlPlanePort = {
    async openRun() {},
    async checkpointSession(snapshot) { checkpoint = structuredClone(snapshot); },
    async appendEvent(event) {
      if (!("sourceEventId" in event)) throw new Error("Expected a PRP event");
      const prior = events.get(event.sourceEventId);
      if (prior) expect(event).toEqual(prior);
      else events.set(event.sourceEventId, structuredClone(event));
      return { cursor: events.size, highestContiguousSourceSeq: event.sourceSeq, disposition: prior ? "duplicate" : "committed" };
    },
    async replayEvents(query) {
      const replay = [...events.values()].filter(event => event.sourceInstanceId === query.sourceInstanceId && event.sourceSeq > query.afterSourceSeq);
      return { events: replay, highestContiguousSourceSeq: replay.at(-1)?.sourceSeq ?? query.afterSourceSeq };
    },
    completeRun: publish,
  };
  const operation = (action: ExternalProviderOperation["action"], args: Record<string, unknown>): ExternalProviderOperation => ({
    requestId: randomUUID(), bindingId: input.provider.binding.bindingId, bindingGeneration: 1, runId: input.binding.runId,
    normalizedSessionId: identity.normalizedSessionId, turnId: identity.turnId, assignmentRevision: 1,
    action, input: args, digest: externalOperationDigest(action, args),
  });
  const execute = (options: Partial<Parameters<typeof executeNativeSession>[0]>) => executeNativeSession({
    input, backend: new HarnessDriverBackend(new RunnerdMuseDriver(runnerOptions)), controlPlane: port,
    runnerInstanceId: identity.runnerInstanceId, controlPlaneInstanceId: `${identity.runnerInstanceId}:control`, timeoutMs: 15000,
    requireSessionCloseBeforeReturn: true, onSession: value => { if (value) session = value; }, ...options,
  });
  const running = execute({
    signal: originalAbort.signal,
    controlPlane: {
      ...port,
      async completeRun(completion) {
        originalCompletion.resolve(completion);
        originalAbort.signal.throwIfAborted();
        await new Promise<never>((_, reject) => {
          originalAbort.signal.addEventListener("abort", () => reject(originalAbort.signal.reason), { once: true });
        });
      },
    },
  });
  void running.catch(() => undefined);
  try {
    await Promise.race([vi.waitFor(() => expect(dispatchCount).toBe(1), { timeout: 10000 }), running]);
    await send!(operation("accept", {}));
    const proposal = operation("tool", { name: "paperclip_finish", arguments: result });
    await send!(proposal);
    await vi.waitFor(() => expect(settlements.get(proposal.requestId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
    const finish = operation("finish", { result });
    await send!(finish);
    await vi.waitFor(() => expect(settlements.get(finish.requestId)).toEqual({ status: "completed" }), { timeout: 10000 });
    const beforeRestart = await Promise.race([originalCompletion.promise, running]);
    expect(beforeRestart).toMatchObject({ turnId: identity.turnId });
    expect(checkpoint).toMatchObject({ activeTurnId: null, terminal: { runTerminalState: "succeeded" },
      terminalTurns: [{ turnId: identity.turnId, fingerprint: expect.any(String) }] });
    expect(publish).not.toHaveBeenCalled();

    await session!.detachControllerForRestart!();
    originalAbort.abort(new Error("Original controller replaced"));
    await expect(running).rejects.toThrow("Original controller replaced");

    const adopted = new RunnerdMuseDriver({
      ...runnerOptions,
      adoptExistingRunner: {
        ...spawned!,
        isAlive: () => {
          process.kill(spawned!.pid, 0);
          return true;
        },
      },
    });
    await expect(execute({ backend: new HarnessDriverBackend(adopted), persistedSession: checkpoint })).resolves.toMatchObject({
      turnId: identity.turnId, result: { reportedWorkDisposition: "done", summary: result.summary },
    });
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0]?.[0]).toEqual(beforeRestart);
    expect(dispatchCount).toBe(1);
    expect([...events.values()].filter(event => event.eventType === "item.completed" && event.payload.channel === "final")
      .map(event => event.payload.text)).toEqual([result.summary]);
  } finally {
    originalAbort.abort(new Error("Test cleanup"));
    await running.catch(() => undefined);
    await session?.detachControllerForRestart?.().catch(() => {});
    if (spawned) { try { process.kill(spawned.pid, "SIGTERM"); } catch {} }
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it("rejects bridge-unsupported questions at native admission without a stored request or created event", async () => {
  const root = await mkdtemp(join(tmpdir(), "muse-question-admission-"));
  await writeFile(join(root, "AGENTS.md"), "Use only first-party tools.");
  const input = execution(root);
  let send: ((operation: ExternalProviderOperation) => Promise<void>) | undefined;
  let spawned: { pid: number; processGroupId: number | null; startedAt: string } | undefined;
  const options: RunnerdMuseDriverOptions = {
    execution: input, stateDirectory: join(root, "state"), runnerBinary: resolve("runner/target/debug/paperclip-runnerd"),
    identity: { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
      normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId },
    onSpawn: async process => { spawned = process; },
    port: { dispatch: async () => "acknowledge" as const, settle: async () => {}, inputAvailable: async () => {},
      attach: async callback => { send = callback; return async () => { send = undefined; }; } },
  };
  const operation = (args: Record<string, unknown>): ExternalProviderOperation => ({
    requestId: randomUUID(), bindingId: input.provider.binding.bindingId, bindingGeneration: 1, runId: input.binding.runId,
    normalizedSessionId: input.session.normalizedSessionId!, turnId: options.identity.turnId, assignmentRevision: 1,
    action: "request_user_input", input: args, digest: externalOperationDigest("request_user_input", args),
  });
  const driver = new RunnerdMuseDriver(options);
  const session = await driver.openSession({ runId: input.binding.runId, normalizedSessionId: input.session.normalizedSessionId!, workingDirectory: root });
  const events: PrpEvent[] = [];
  let eventReadFailure: unknown;
  const reading = (async () => { for await (const event of session.events()) events.push(event); })()
    .catch(error => { eventReadFailure = error; });
  try {
    await session.startTurn({ message: { role: "user", text: "Ask a supported synthetic question." } });
    const accept = operation({});
    await send!({ ...accept, action: "accept", digest: externalOperationDigest("accept", {}) });
    const valid = { schema: "paperclip.question_set.v1", questions: [{ id: ".question", prompt: "Amount?", required: true,
      answerMode: "text", textValidation: { inputType: "integer", minimum: 1, maximum: 10 } }] };
    const unsupported = [
      { requestId: ".question", questionSet: valid },
      { requestId: "_question", questionSet: valid },
      { requestId: "q".repeat(161), questionSet: valid },
      { requestId: "question-pattern", questionSet: { ...valid, questions: [{ ...valid.questions[0], textValidation: { pattern: "^[0-9]+$" } }] } },
      { requestId: "question-bounds", questionSet: { ...valid, questions: [{ ...valid.questions[0], textValidation: { minimum: 10, maximum: 1 } }] } },
    ];
    await vi.waitFor(() => expect(events.some(event => event.eventType === "external_provider.operation_settled"
      && event.payload.requestId === accept.requestId)).toBe(true), { timeout: 10000 });
    for (const args of unsupported) {
      const before = JSON.parse(await readFile(join(root, "state/runner/muse-provider-state.json"), "utf8"));
      const ask = operation(args);
      await expect(send!(ask)).rejects.toThrow("dot_runner_operation_rejected");
      const after = JSON.parse(await readFile(join(root, "state/runner/muse-provider-state.json"), "utf8"));
      expect(after).not.toHaveProperty("runtimeInputs");
      expect(after.operations).toEqual(before.operations);
      expect(await session.read!()).toMatchObject({ status: "running", pendingRuntimeRequests: [], unconsumedInputs: 0 });
      expect(events.filter(event => event.eventType === "runtime_request.created")).toEqual([]);
      expect(events.some(event => event.eventType === "external_provider.operation_settled"
        && event.payload.requestId === ask.requestId)).toBe(false);
      expect(eventReadFailure).toBeUndefined();
    }
    await send!(operation({ requestId: "1question._:-", questionSet: valid }));
    await vi.waitFor(() => expect(session.pendingRuntimeRequests!()).toMatchObject([{ requestId: "1question._:-", input: valid }]), { timeout: 10000 });
    const snapshot = await session.snapshot();
    expect(snapshot.pendingRuntimeRequests).toHaveLength(1);
    expect(events.filter(event => event.eventType === "runtime_request.created")).toHaveLength(1);
    expect(eventReadFailure).toBeUndefined();
  } finally {
    await session.close({ reason: "Test cleanup", force: true }).catch(() => {});
    await reading;
    if (spawned) { try { process.kill(spawned.pid, "SIGTERM"); } catch {} }
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

it("keeps the exact Muse question and assignment alive past the native live window, then settles a delayed answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "muse-native-live-window-"));
  await writeFile(join(root, "AGENTS.md"), "Use only first-party tools.");
  const input = execution(root);
  const events: PrpEvent[] = [];
  const dispatches: Array<{ sourceEventId: string; payload: Record<string, unknown> }> = [];
  const deliveries: Array<{ sourceEventId: string; payload: Record<string, unknown> }> = [];
  const settlements = new Map<string, Record<string, unknown>>();
  let send: ((operation: ExternalProviderOperation) => Promise<void>) | undefined;
  let spawned: { pid: number; processGroupId: number | null; startedAt: string } | undefined;
  let nativeSession: NativeSession | undefined;
  let handoffSpy: ReturnType<typeof vi.spyOn> | undefined;
  let completed = false;
  const identity = { runnerInstanceId: randomUUID(), environmentLeaseId: randomUUID(), runId: input.binding.runId,
    normalizedSessionId: input.session.normalizedSessionId!, turnId: "turn-" + input.binding.runId, itemId: "item-" + input.binding.runId };
  const driver = new RunnerdMuseDriver({
    execution: input, stateDirectory: join(root, "state"), identity,
    runnerBinary: resolve("runner/target/debug/paperclip-runnerd"), onSpawn: async process => { spawned = process; },
    port: { dispatch: async event => { dispatches.push(event); return "acknowledge" as const; }, inputAvailable: async event => { deliveries.push(event); },
      settle: async event => { settlements.set(String(event.payload.requestId), event.payload.outcome as Record<string, unknown>); },
      attach: async callback => { send = callback; return async () => { send = undefined; }; } },
  });
  const port: ControlPlanePort = {
    async openRun() {}, async checkpointSession() {},
    async appendEvent(event) {
      const durable = event as PrpEvent;
      if (!events.some(saved => saved.sourceEventId === durable.sourceEventId)) events.push(structuredClone(durable));
      return { cursor: events.length, highestContiguousSourceSeq: durable.sourceSeq, disposition: "committed" };
    },
    async replayEvents(query) {
      const replay = events.filter(event => event.sourceInstanceId === query.sourceInstanceId && event.sourceSeq > query.afterSourceSeq);
      return { events: replay, highestContiguousSourceSeq: replay.at(-1)?.sourceSeq ?? query.afterSourceSeq };
    },
    async completeRun() { completed = true; },
  };
  const abort = new AbortController();
  const running = executeNativeSession({ input, backend: new HarnessDriverBackend(driver), controlPlane: port,
    runnerInstanceId: identity.runnerInstanceId, controlPlaneInstanceId: randomUUID(), runtimeInputLiveWindowMs: 60,
    requireSessionCloseBeforeReturn: true, signal: abort.signal,
    onSession: session => { if (session) { nativeSession = session; handoffSpy = vi.spyOn(session, "handoffRuntimeRequest"); } },
  });
  void running.catch(() => undefined);
  const operation = (action: ExternalProviderOperation["action"], args: Record<string, unknown>): ExternalProviderOperation => ({
    requestId: randomUUID(), bindingId: input.provider.binding.bindingId, bindingGeneration: 1, runId: input.binding.runId,
    normalizedSessionId: identity.normalizedSessionId, turnId: identity.turnId, assignmentRevision: 1,
    action, input: args, digest: externalOperationDigest(action, args),
  });
  let stage = "assignment-dispatch";
  try {
    await vi.waitFor(() => expect(dispatches).toHaveLength(1), { timeout: 10000 });
    expect(await nativeSession!.capabilities()).toMatchObject({ runtimeRequestResolution: true, runtimeRequestHandoff: true });
    await send!(operation("accept", {}));
    stage = "durable-question-handoff";
    const progress = operation("progress", { text: "Checking the environment…" });
    await send!(progress);
    await send!(progress);
    const requestId = "delayed-native-question";
    const questionSet = { schema: "paperclip.question_set.v1", questions: [{ id: "environment", prompt: "Which environment?", required: true,
      answerMode: "single_select", options: [{ id: "test", label: "Test" }] }] };
    await send!(operation("request_user_input", { requestId, questionSet }));
    await vi.waitFor(() => expect(handoffSpy).toHaveBeenCalledOnce(), { timeout: 10000 });
    expect(handoffSpy!.mock.results[0]!.value).toMatchObject({ result: "handed_off" });
    const checkpoint = JSON.parse(await readFile(join(root, "state/runner/muse-provider-state.json"), "utf8"));
    expect(checkpoint).toMatchObject({ lifecycle: "running", runtimeInputs: { [requestId]: { request: { requestId, status: "pending" }, response: null, consumed: false } } });
    expect(events.filter(event => event.eventType === "runtime_request.created")).toHaveLength(1);
    expect(events.some(event => ["runtime_request.expired", "turn.cancelled", "run.terminal"].includes(event.eventType))).toBe(false);
    expect(completed).toBe(false);
    const response = { schema: "paperclip.question_response.v1" as const, answers: { environment: { selectedOptionIds: ["test"] } } };
    stage = "delayed-answer-resolution";
    await nativeSession!.resolveRuntimeRequest!({ commandId: "question_delayed-interaction", requestId, turnId: identity.turnId, resolution: { action: "submit", response } });
    await vi.waitFor(() => expect(events.some(event => event.eventType === "runtime_request.resolved")).toBe(true), { timeout: 10000 });
    const resolved = events.find(event => event.eventType === "runtime_request.resolved")!;
    expect(resolved.payload).toMatchObject({ requestId, turnId: identity.turnId, action: "submit", response });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1), { timeout: 10000 });
    const inputDigest = digestPaperclipSemanticContent({ requestId, turnId: identity.turnId, response });
    const consume = operation("consume_input", { requestId, inputDigest });
    stage = "answer-ingestion";
    await send!(consume);
    await vi.waitFor(() => expect(settlements.get(consume.requestId)).toMatchObject({ status: "consumed", requestId, inputDigest }), { timeout: 10000 });
    const result = { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Ingested the delayed answer",
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [] }], remainingWork: [] },
      evidence: [], verification: [], attentionRequests: [], artifacts: [] };
    stage = "canonical-completion";
    const completion = operation("tool", { name: "paperclip_finish", arguments: result });
    await send!(completion);
    await vi.waitFor(() => expect(settlements.get(completion.requestId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
    await send!(operation("finish", { result }));
    stage = "native-finalization";
    await expect(running).resolves.toMatchObject({ result: { reportedWorkDisposition: "done" } });
    expect(completed).toBe(true);
    expect(events.filter(event => event.eventType === "item.completed" && event.payload.kind === "agentMessage")
      .map(event => event.payload)).toMatchObject([
      { channel: "progress", text: progress.input.text },
      { channel: "final", text: result.summary },
    ]);
    expect(events.some(event => event.eventType === "runtime_request.expired")).toBe(false);
    expect(handoffSpy).toHaveBeenCalledOnce();
  } catch (error) {
    throw new Error(`Muse native live-window regression failed at ${stage}`, { cause: error });
  } finally {
    abort.abort(new Error("Synthetic native live-window test cleanup"));
    const settled = await Promise.race([
      running.then(() => true, () => true),
      new Promise<false>(resolve => setTimeout(() => resolve(false), 5000)),
    ]);
    handoffSpy?.mockRestore();
    if (spawned) { try { process.kill(spawned.pid, "SIGTERM"); } catch {} }
    if (settled) await rm(root, { recursive: true, force: true });
  }
}, 45000);
