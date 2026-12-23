import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { DurablePrpControlPlane, RunnerProcessHandle, PrpWireConnection, TransportCloseReason } from "../control-plane/durable-prp-control-plane.js";
import type { RunnerReleaseResumeOutcome } from "../control-plane/runner-execution-driver.js";
import { createCapabilityRunnerdCodexTransport, readRunnerdArtifactBinding } from "./runnerd-codex-transport.js";
import { defaultCapabilityRunnerdBinary, fakeCodex, fakeCodexArgs } from "../../test/support/runnerd-transport.js";
import { createPrivateHostControlFixture } from "../../test/support/private-host-control.js";
import { CodexAppServerDriver } from "../drivers/codex/codex-app-server-driver.js";
import { createCodexTaskEnvelope } from "../contracts/codex.js";
import type { HarnessSession, PersistedHarnessSession } from "../contracts/harness-driver.js";
import { QUALIFIED_ACPX_PROFILES } from "../drivers/acpx/qualified-profiles.js";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest, type RunnerProviderLaunchRequirements } from "./runner-provider-launch.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const parkId = (source: Record<string, unknown>) => `park_${digest(JSON.stringify(Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b)))))}`;

async function nativeWire(port: number, path: string, closeGate?: Promise<void>): Promise<PrpWireConnection> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port, path, headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
    } });
    request.on("error", () => reject(new Error("Fixture listener unavailable")));
    request.on("response", response => { response.resume(); reject(new Error("Fixture listener upgrade refused")); });
    request.setTimeout(1_000, () => request.destroy(new Error("Fixture listener timeout")));
    request.on("upgrade", (_response, socket, head) => {
      request.setTimeout(0);
      let buffer = Buffer.alloc(0), handler: ((value: unknown) => void) | undefined;
      const pending: unknown[] = [], closed = new Set<(reason: TransportCloseReason) => void>();
      const send = (opcode: number, payload: Buffer) => {
        const mask = randomBytes(4), bytes = Buffer.from(payload);
        for (let index = 0; index < bytes.length; index++) bytes[index] ^= mask[index % 4]!;
        const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65_536 ? 4 : 10);
        header[0] = 0x80 | opcode;
        if (header.length === 2) header[1] = 0x80 | payload.length;
        else if (header.length === 4) { header[1] = 0xfe; header.writeUInt16BE(payload.length, 2); }
        else { header[1] = 0xff; header.writeBigUInt64BE(BigInt(payload.length), 2); }
        socket.write(Buffer.concat([header, mask, bytes]));
      };
      const consume = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2) {
          if ((buffer[0]! & 0x80) === 0 || (buffer[1]! & 0x80) !== 0) { socket.destroy(); return; }
          let length = buffer[1]! & 0x7f, offset = 2;
          if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
          else if (length === 127) {
            if (buffer.length < 10) return;
            const size = buffer.readBigUInt64BE(2);
            if (size > 4_194_304n) { socket.destroy(); return; }
            length = Number(size); offset = 10;
          }
          if (buffer.length < offset + length) return;
          const opcode = buffer[0]! & 0x0f, payload = buffer.subarray(offset, offset + length);
          buffer = buffer.subarray(offset + length);
          if (opcode === 8) { socket.destroy(); return; }
          if (opcode === 9) { send(10, payload); continue; }
          if (opcode !== 1) continue;
          try { const value: unknown = JSON.parse(payload.toString("utf8")); if (handler) handler(value); else pending.push(value); }
          catch { socket.destroy(); return; }
        }
      };
      socket.on("data", consume);
      socket.on("close", () => {
        const notify = () => { for (const close of closed) close({ message: "fixture route closed" }); };
        if (closeGate) void closeGate.then(notify); else notify();
      });
      socket.on("error", () => {});
      resolve({ sendJson: value => send(1, Buffer.from(JSON.stringify(value))), close: () => socket.destroy(),
        onJson: receive => { handler = receive; for (const value of pending.splice(0)) receive(value); },
        onClose: close => { closed.add(close); } });
      consume(head);
    });
    request.end();
  });
}

it.skipIf(process.platform === "win32").each(["cached", "lost claim reply", "cache adoption", "adoption close without attach", "adoption connection failure", "acpx cache adoption", "acpx adoption close without attach", "acpx relaunched adoption", "acpx slow restart", "unavailable", "claim cancellation", "expired ticket", "late claim reply", "held past deadline", "release admission", "no cleanup callback", "adoption no cleanup callback", "resume no cleanup callback", "deferred turn after close", "late wire close", "empty goal snapshot", "early claim", "early claim abandoned", "early claim cancellation", "early claim expired", "early claim stale ticket", "relaunched same build", "relaunched incompatible build", "relaunched flush retry"] as const)(
  "releases and resumes the native Codex source before attachment (%s)", async mode => {
    const root = await mkdtemp(join(tmpdir(), "runner-release-resume-"));
    const acpx = mode === "acpx cache adoption" || mode === "acpx adoption close without attach" || mode === "acpx relaunched adoption" || mode === "acpx slow restart";
    const sidecar = join(root, "sidecar"), sidecarScript = join(root, "sidecar-entry");
    const restartStarted = join(root, "restart-started");
    if (acpx) {
      const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
      const fake = resolve(import.meta.dirname, "../../runner/target/debug/fake-acpx-sidecar");
      await writeFile(sidecarScript, "qualified fixture entry");
      const restartDelay = mode === "acpx slow restart"
        ? `if [ -e ${quote(join(root, "calls"))} ]; then touch ${quote(restartStarted)}; sleep 1.5; fi\n` : "";
      await writeFile(sidecar, `#!/bin/sh\n${restartDelay}exec ${quote(fake)} --mode source-reconcile --profile-digest ${quote(QUALIFIED_ACPX_PROFILES.claude.commandDigest)} --journal ${quote(join(root, "calls"))} --source-fault ${quote(join(root, "fault"))}\n`, { mode: 0o700 });
    }
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Fixture listener unavailable");
    const port = address.port;
    await new Promise<void>(resolve => listener.close(() => resolve()));
    const fixture = createPrivateHostControlFixture();
    let relaunchFixture: ReturnType<typeof createPrivateHostControlFixture> | undefined;
    let launchSpec: Parameters<typeof fixture.launch>[0] | undefined;
    const identity = { runnerInstanceId: "retained-runner", environmentLeaseId: "retained-lease", runId: "source-run",
      normalizedSessionId: "retained-session", turnId: "source-turn", itemId: "source-item" };
    const binary = defaultCapabilityRunnerdBinary();
    const runnerFile = join(root, "runner/runner-state.json");
    const claimTicketDigests: string[] = [], routeRuns: string[] = [];
    let deliverOldClose!: () => void;
    const oldCloseGate = new Promise<void>(resolve => { deliverOldClose = resolve; });
    const goalGate = join(root, "goal-tail-gate");
    let authority: DurablePrpControlPlane | undefined;
    let claimantRunId = identity.runId;
    let handle: RunnerProcessHandle | undefined;
    let loseReply = mode === "lost claim reply";
    let closeCheckpoint = 0, claimAccepted = false, adopting = false;
    let acceptClaim!: () => void;
    const acceptedClaim = new Promise<void>(resolve => { acceptClaim = resolve; });
    let releaseClaim!: () => void;
    const claimReceipt = new Promise<void>(resolve => { releaseClaim = resolve; });
    let expireClock: ReturnType<typeof vi.spyOn> | undefined;
    let holdMeasuredTurn = false, enterMeasuredTurn!: () => void, finishMeasuredTurn!: () => void;
    const measuredTurn = new Promise<void>(resolve => { enterMeasuredTurn = resolve; });
    const heldMeasuredTurn = new Promise<void>(resolve => { finishMeasuredTurn = resolve; });
    const sockets = new Set<PrpWireConnection>();
    const registration = async (core: DurablePrpControlPlane, source = core.store.state.identity) => {
      if ((mode === "late claim reply" || mode === "held past deadline" || mode === "early claim expired") && claimAccepted) throw new Error("Fixture source authentication started after expiry");
      authority = core;
      let socket: PrpWireConnection | undefined;
      return {
        connection: { mode: "listen" as const, listenAddress: "0.0.0.0" as const, listenPort: port, listenPath: `/api/runner/v1/connect/${source.runId}` },
        activate: async () => {
          if (mode === "adoption connection failure" && adopting) {
            throw new Error("Fixture adopted connection failed");
          }
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            let candidate: PrpWireConnection;
            try { candidate = await nativeWire(port, `/api/runner/v1/connect/${source.runId}`, mode === "late wire close" && routeRuns.length === 0 ? oldCloseGate : undefined); }
            catch { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
            sockets.add(candidate);
            socket = candidate;
            const attachment = core.attachWireConnection(candidate);
            await vi.waitFor(() => expect(attachment.isAuthenticated()).toBe(true), { timeout: 5_000 });
            routeRuns.push(source.runId);
            return;
          }
          throw new Error("Fixture source authentication timed out");
        },
        checkpoint: mode === "no cleanup callback" || mode === "deferred turn after close" || (mode === "adoption no cleanup callback" && adopting) || (mode === "resume no cleanup callback" && claimAccepted) ? undefined : async (settlement: "settled" | "unsettled") => {
          expect(settlement).toBe(mode === "adoption close without attach" || mode === "acpx adoption close without attach" ? "settled" : "unsettled");
          closeCheckpoint += 1;
          await (relaunchFixture ?? fixture).close();
        },
        release: async () => { socket?.close(); },
      };
    };
    const pair = {
      release: vi.fn(async (source: typeof identity) => {
        const state = await read(runnerFile);
        const result = await (relaunchFixture ?? fixture).request({ op: "park", id: parkId(source), identity: source,
          lastControllerCommandSeq: state.lastControllerCommandSeq, ackedSourceSeq: state.ackedSourceSeq });
        if (result.status !== "parked") throw new Error("Fixture park receipt unavailable");
        if (mode === "late wire close" && source.runId === identity.runId) expect(authority!.activeRunnerConnectionCount()).toBe(1);
      }),
      resume: vi.fn(async (source: typeof identity, ticket: string): Promise<RunnerReleaseResumeOutcome> => {
        claimTicketDigests.push(digest(ticket));
        if (mode === "relaunched incompatible build") {
          return { outcome: "resumed", runner: { version: "0.0.1", digest: `sha256:${"f".repeat(64)}` } };
        }
        if (mode === "unavailable") {
          expect(handle?.isExitConfirmed?.()).toBe(true);
          return "unavailable";
        }
        if (mode === "acpx relaunched adoption") {
          await fixture.close();
          relaunchFixture = createPrivateHostControlFixture();
          handle = relaunchFixture.launch({
            ...launchSpec!,
            args: [...launchSpec!.args, "--acpx-park-relaunch"],
            environment: { ...launchSpec!.environment, PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: ticket },
          });
          const { version, digest: runnerDigest } = readRunnerdArtifactBinding(binary);
          return { outcome: "resumed", runner: { version, digest: runnerDigest } };
        }
        const result = await fixture.request({ op: "claim", id: `claim_${claimantRunId}`,
          parkId: parkId(source), bootstrapTicket: ticket });
        if (result.status !== "claimed") throw new Error("Fixture claim receipt unavailable");
        claimAccepted = true; acceptClaim();
        if (mode === "claim cancellation" || mode === "held past deadline" || mode === "early claim" || mode === "early claim cancellation") await claimReceipt;
        if (mode === "expired ticket" || mode === "late claim reply" || mode === "early claim expired") {
          expireClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
          if (mode === "expired ticket") throw new Error("Fixture lost claim reply past ticket lifetime");
        }
        if (loseReply) { loseReply = false; throw new Error("Fixture lost claim reply"); }
        if (mode === "relaunched same build" || mode === "relaunched flush retry") {
          const { version, digest: runnerDigest } = readRunnerdArtifactBinding(binary);
          if (mode === "relaunched flush retry" && pair.resume.mock.calls.length === 1) {
            vi.spyOn(authority!, "flushCheckpoint").mockRejectedValueOnce(new Error("Fixture checkpoint write failed"));
          }
          return { outcome: "resumed", runner: { version, digest: runnerDigest } };
        }
        return "resumed";
      }),
    };
    const acpxArguments = acpx ? ["--acpx-launch-authority-digest", `sha256:${digest("fixture authority")}`,
      "--acpx-sidecar-command", sidecar, "--acpx-sidecar-command-sha256", `sha256:${digest(await readFile(sidecar, "utf8"))}`,
      "--acpx-sidecar-script", sidecarScript, "--acpx-sidecar-script-sha256", `sha256:${digest("qualified fixture entry")}`] : [];
    const launch = vi.fn((spec: Parameters<typeof fixture.launch>[0]) => {
      launchSpec = { ...spec, args: [...spec.args, ...acpxArguments] };
      handle = fixture.launch(launchSpec);
      return handle;
    });
    const options = { runnerBinary: binary, runnerArtifact: readRunnerdArtifactBinding(binary), stateDirectory: root,
      codexCommand: fakeCodex, codexArgs: fakeCodexArgs(root, ...(mode === "empty goal snapshot" ? ["--durable-turn-ids", "--late-accounting-tail-gate", goalGate, "--late-active-goal"] : [])), prpIdentity: identity,
      get authorityRunId() { return claimantRunId; }, lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
      runnerProcessLauncher: launch, controlPlaneRegistration: registration, releaseResume: pair,
      ...((mode === "release admission" || mode === "deferred turn after close") ? { measureOperation: async <T>(phase: string, work: () => Promise<T>): Promise<T> => {
        if (phase === "runner.transport.turn_start" && holdMeasuredTurn) { enterMeasuredTurn(); await heldMeasuredTurn; }
        return work();
      } } : {}),
      ...(acpx ? { provider: "acpx" as const, acpxAgent: "claude" as const, acpxRuntimeDirectory: join(root, "acpx"),
        prepareLaunch: async (input: RunnerProviderLaunchRequirements) => ({ configurationId: `fixture-${input.identity.runId}`, requirementsDigest: runnerLaunchRequirementsDigest(input),
          provider: createRunnerProviderLaunch(input, { options: {}, root, cwd: root, codexHome: root, codexCommand: "", providerNodeCommand: sidecar, opencodeProxyPath: "", acpxSidecarPath: sidecarScript }) }) } : {}) };
    const intervals = new Set<unknown>(), originalInterval = globalThis.setInterval, originalClear = globalThis.clearInterval;
    const armInterval = vi.spyOn(globalThis, "setInterval").mockImplementation((...args: Parameters<typeof setInterval>) => {
      const timer = originalInterval(...args);
      if (args[1] === 5 || args[1] === 250) intervals.add(timer);
      return timer;
    });
    const clearInterval = vi.spyOn(globalThis, "clearInterval").mockImplementation((...args: Parameters<typeof globalThis.clearInterval>) => {
      intervals.delete(args[0]); originalClear(...args);
    });
    let bundle = createCapabilityRunnerdCodexTransport(options);
    let recoveredSession: HarnessSession | undefined;
    const complete = async () => {
      if (recoveredSession) {
        await recoveredSession.startTurn({ message: { role: "user", text: "Complete the fixture follow-up" } });
        for await (const event of recoveredSession.events()) if (event.eventType === "turn.completed") return;
        throw new Error("Fixture follow-up terminal unavailable");
      }
      const terminal = (async () => { for await (const event of bundle.transport.notifications()) if (event.method === "turn/completed") return; })();
      await bundle.transport.request("turn/start", { input: [{ type: "text", text: "Complete the fixture turn" }] });
      await terminal;
    };
    try {
      const opened = await bundle.transport.request("thread/start", { cwd: root, dynamicTools: [], ...(acpx ? { model: "explicit-source-model" } : {}) });
      const threadId = String((opened.thread as { id: string }).id);
      await complete();
      if (mode === "acpx slow restart") {
        await vi.waitFor(async () => expect(await readFile(restartStarted, "utf8")).toBe(""));
        expect(await bundle.transport.release!()).toEqual(identity);
        expect(pair.release).toHaveBeenCalledOnce();
        expect(authority!.store.state.commands.filter(command => command.type === "runner.drain")).toHaveLength(1);
      }
      if (mode === "empty goal snapshot") {
        await writeFile(goalGate, "release late goal");
        await vi.waitFor(() => expect(authority!.store.state.committedEvents.some(event => event.eventType === "session.goal.updated"
          && ((event.envelope.payload as { payload?: { goal?: { status?: string } } }).payload?.goal?.status === "active"))).toBe(true));
        await complete();
        await vi.waitFor(() => expect(authority!.store.state.committedEvents.filter(event => ["session.goal.updated", "session.goal.snapshot"].includes(event.eventType)).at(-1)?.envelope.payload).toMatchObject({ payload: { goal: null, workingNow: false } }));
        const goalEvents = authority!.store.state.committedEvents.filter(event => ["session.goal.updated", "session.goal.snapshot"].includes(event.eventType));
        const latest = goalEvents.at(-1)!;
        expect(latest.eventType).toBe("session.goal.snapshot");
        expect(latest.envelope.payload).toMatchObject({ payload: { goal: null, workingNow: false } });
        expect(goalEvents.slice(0, -1).some(event => (event.envelope.payload as { payload?: { goal?: { status?: string } } }).payload?.goal?.status === "active")).toBe(true);
      }
      if (mode === "deferred turn after close") {
        holdMeasuredTurn = true;
        const starting = bundle.transport.request("turn/start", { input: [{ type: "text", text: "Must not start after close" }] });
        void starting.catch(() => undefined);
        await measuredTurn;
        await bundle.transport.close();
        const commands = authority!.store.state.commands.length;
        expect(handle!.isExitConfirmed?.()).toBe(true);
        finishMeasuredTurn();
        await expect(starting).rejects.toThrow("closed");
        expect(authority!.store.state.commands).toHaveLength(commands);
        return;
      }
      if (mode === "cached") {
        const core = authority!, events = core.store.state.committedEvents, last = events.at(-1)!;
        for (const [eventType, payload] of [["turn.started", {}], ["session.goal.updated", { goal: { status: "active" } }],
          ["session.goal.updated", { goal: { status: "paused" }, workingNow: true }],
          ["session.goal.cleared", { goal: null, workingNow: true }], ["session.goal.snapshot", { goal: null, workingNow: true }]] as const) {
          events.push({ ...last, eventType, envelope: { ...last.envelope, payload: { payload } } });
          try { expect(await bundle.transport.release!()).toBe(false); }
          finally { events.pop(); }
          expect(pair.release).not.toHaveBeenCalled();
          expect(core.activeRunnerConnectionCount()).toBe(1);
        }
        const unsettled = vi.spyOn(core, "semanticToolResultsSettled").mockReturnValue(false);
        try { expect(await bundle.transport.release!()).toBe(false); }
        finally { unsettled.mockRestore(); }
        expect(pair.release).not.toHaveBeenCalled();
        await complete();
      }
      if (mode === "no cleanup callback") {
        const released = await bundle.transport.release!();
        if (released === false) await complete();
        await expect(bundle.transport.close()).resolves.toBeUndefined();
        expect(released).toBe(false);
        expect(pair.release).not.toHaveBeenCalled();
        expect(closeCheckpoint).toBe(0);
        expect(handle!.isExitConfirmed?.()).toBe(true);
        return;
      }
      if (mode === "release admission") {
        holdMeasuredTurn = true;
        const earlierStart = bundle.transport.request("turn/start", { input: [{ type: "text", text: "Deferred measured turn" }] });
        void earlierStart.catch(() => undefined);
        await measuredTurn;
        const core = authority!, originalFlush = core.flushCheckpoint.bind(core);
        let entered!: () => void, finish!: () => void;
        const flushing = new Promise<void>(resolve => { entered = resolve; });
        const held = new Promise<void>(resolve => { finish = resolve; });
        const flush = vi.spyOn(core, "flushCheckpoint").mockImplementationOnce(async () => {
          entered(); await held; await originalFlush();
        });
        const releasing = bundle.transport.release!();
        try {
          await flushing;
          const commands = core.store.state.commands.length;
          finishMeasuredTurn();
          await expect(earlierStart).rejects.toThrow("run_attachment_in_progress");
          for (const method of ["thread/read", "thread/resume", "thread/turns/list", "thread/goal/get"]) {
            await expect(bundle.transport.request(method, { threadId })).rejects.toThrow("run_attachment_in_progress");
          }
          await expect(bundle.transport.request("initialize", {})).resolves.toEqual({ user: {} });
          await expect(bundle.transport.request("turn/start", { input: [{ type: "text", text: "Must stay fenced" }] }))
            .rejects.toThrow("run_attachment_in_progress");
          await expect(bundle.transport.request("thread/goal/set", { threadId, objective: "Must stay fenced" }))
            .rejects.toThrow("run_attachment_in_progress");
          expect(core.store.state.commands).toHaveLength(commands);
        } finally { finishMeasuredTurn(); finish(); flush.mockRestore(); await Promise.allSettled([earlierStart, releasing]); }
      }
      await vi.waitFor(async () => expect(await bundle.transport.release!()).toEqual(identity), { timeout: 5_000 });
      if (mode === "cached") {
        const source = await bundle.transport.release!();
        expect(source).toEqual(identity);
        if (source !== false) source.runId = "changed-return-value";
        expect(await bundle.transport.release!()).toEqual(identity);
        expect(pair.release).toHaveBeenCalledOnce();
      }
      if (mode === "late wire close") expect(authority!.activeRunnerConnectionCount()).toBe(0);
      await vi.waitFor(() => expect(authority?.activeRunnerConnectionCount()).toBe(0));
      expect(intervals.size).toBe(0);
      expect(launch).toHaveBeenCalledOnce();
      await expect(bundle.transport.request("turn/start", { input: [] })).rejects.toThrow("release_resume_pending");
      await expect(bundle.transport.request("thread/resume", { threadId })).rejects.toThrow("release_resume_pending");
      claimantRunId = "claimant-run";
      if (mode === "cache adoption" || mode === "adoption close without attach" || mode === "adoption connection failure" || mode === "acpx cache adoption" || mode === "acpx adoption close without attach" || mode === "acpx relaunched adoption" || mode === "adoption no cleanup callback") {
        await bundle.transport.detachControllerForRestart!();
        adopting = true;
        bundle = createCapabilityRunnerdCodexTransport({ ...options, get authorityRunId() { return claimantRunId; },
          releaseResume: { ...pair, releasedSource: identity, ...(mode === "acpx relaunched adoption" ? { releasedSourceRunner: readRunnerdArtifactBinding(binary) } : {}) },
          adoptExistingRunner: { pid: handle!.child.pid ?? null, processGroupId: handle!.processGroupId ?? null,
            startedAt: handle!.startedAt ?? null, isAlive: () => handle!.isExitConfirmed?.() === false,
            signal: () => { handle!.child.kill("SIGKILL"); return true; } },
          resumeProviderSession: { driverSessionId: threadId, providerSessionId: threadId },
        });
        const request = vi.spyOn(bundle.transport, "request");
        const driver = new CodexAppServerDriver({ conversationMode: "direct",
          taskEnvelope: createCodexTaskEnvelope({ objective: "Complete the fixture turn", contractRevision: "fixture", criteria: [] }),
          transportFactory: () => bundle.transport, workingDirectoryAuthority: "remote_runner", environment: { PAPERCLIP_WORKSPACE_CWD: root },
          ...(acpx ? { capabilities: { goals: false, threadLineage: false }, driverIdentity: { kind: "acpx_runtime", displayName: "Claude via ACPX", version: "fixture" } } : {}) });
        const original = opened.thread as { sessionId: string; providerIdentity?: PersistedHarnessSession["providerIdentity"] };
        const recovered = await driver.recoverSession({ driverKind: acpx ? "acpx_runtime" : "codex_app_server",
          driverSessionId: threadId, providerSessionId: original.sessionId, providerIdentity: original.providerIdentity,
          runId: identity.runId, normalizedSessionId: identity.normalizedSessionId });
        if (mode === "adoption no cleanup callback") {
          expect(recovered.recovered).toBe(false);
          expect(recovered.reason).toContain("released_cleanup_unavailable");
          expect(pair.resume).not.toHaveBeenCalled();
          await bundle.transport.close();
          expect(closeCheckpoint).toBe(0);
          expect(handle!.isExitConfirmed?.()).toBe(false);
          return;
        }
        if (mode === "adoption connection failure") {
          expect(recovered.recovered).toBe(false);
          expect(recovered.reason).toContain("Fixture adopted connection failed");
          expect(pair.resume).toHaveBeenCalledOnce();
          const persisted = await read(join(root, "control-plane", "control-plane-state.json"));
          expect(persisted.commands.some((command: { type?: string; status?: string }) =>
            command.type === "runner.drain" && command.status === "pending")).toBe(false);
          await bundle.transport.close();
          return;
        }
        expect(recovered.recovered, recovered.reason).toBe(true);
        recoveredSession = recovered.session;
        expect(request.mock.calls.map(([method]) => method)).toEqual(expect.arrayContaining(["thread/read", "thread/turns/list", "thread/resume"]));
        expect((await recoveredSession!.snapshot()).driverSessionId).toBe(threadId);
        await expect(bundle.transport.request("thread/resume", { threadId: "foreign-thread" })).rejects.toThrow("history_identity_mismatch");
        await expect(bundle.transport.request("turn/start", { input: [] })).rejects.toThrow("release_resume_pending");
        await expect(bundle.transport.request("thread/goal/set", { threadId, objective: "Must stay fenced" })).rejects.toThrow("release_resume_pending");
        if (mode === "adoption close without attach" || mode === "acpx adoption close without attach") {
          await recoveredSession!.close({ reason: "recovered warm session requires current process configuration" });
          expect(closeCheckpoint).toBe(1);
          expect(handle!.isExitConfirmed?.()).toBe(true);
          expect(await read(runnerFile)).toMatchObject({
            lifecycle: "suspended",
            runId: identity.runId,
            environmentLeaseId: identity.environmentLeaseId,
            runnerInstanceId: identity.runnerInstanceId,
            normalizedSessionId: identity.normalizedSessionId,
          });
          expect(intervals.size).toBe(0);
          return;
        }
      }
      if (mode === "unavailable") await fixture.close();
      if (mode.startsWith("early claim")) {
        expect(bundle.transport.beginRunAttachment!({ runId: claimantRunId })).toBe(true);
        expect(bundle.transport.beginRunAttachment!({ runId: claimantRunId })).toBe(false);
        await vi.waitFor(() => expect(pair.resume).toHaveBeenCalledOnce());
        await expect(bundle.transport.release!()).rejects.toThrow("run_attachment_in_progress");
        await expect(bundle.transport.attachRun!({ runId: "other-run", turnId: "other-turn", itemId: "other-item" })).rejects.toThrow("run_attachment_in_progress");
        await expect(bundle.transport.request("turn/start", { input: [] })).rejects.toThrow("run_attachment_in_progress");
        expect(routeRuns).toEqual([identity.runId]);
      }
      if (mode === "early claim cancellation") {
        await vi.waitFor(() => expect(claimAccepted).toBe(true));
        const closing = bundle.transport.close();
        releaseClaim();
        await closing;
        await expect(bundle.transport.attachRun!({ runId: claimantRunId, turnId: "next-turn", itemId: "next-item" })).rejects.toThrow("closed");
      }
      if (mode === "early claim abandoned" || mode === "early claim stale ticket") {
        await vi.waitFor(async () => expect(await pair.resume.mock.results[0]?.value).toBe("resumed"));
        if (mode === "early claim abandoned") await bundle.transport.close();
        else {
          expireClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
          await expect(bundle.transport.attachRun!({ runId: claimantRunId, turnId: "next-turn", itemId: "next-item" })).rejects.toThrow("reconciliation_expired");
          expireClock.mockRestore(); expireClock = undefined;
          await bundle.transport.close();
        }
        expect(routeRuns).toEqual([identity.runId]);
        expect(pair.release).toHaveBeenCalledOnce();
      }
      if (mode === "held past deadline") vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const attaching = Promise.resolve(recoveredSession
        ? recoveredSession.attachRun!({ runId: claimantRunId })
        : bundle.transport.attachRun!({ runId: claimantRunId, turnId: "next-turn", itemId: "next-item" }));
      void attaching.catch(() => undefined);
      if (mode === "early claim cancellation" || mode === "early claim abandoned" || mode === "early claim stale ticket") {
        await expect(attaching).rejects.toThrow("closed");
      } else if (mode === "early claim") {
        await vi.waitFor(() => expect(claimAccepted).toBe(true));
        let attached = false;
        void attaching.then(() => { attached = true; }, () => undefined);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(attached).toBe(false);
        expect(routeRuns).toEqual([identity.runId]);
        releaseClaim();
        await attaching;
      } else if (mode === "held past deadline") {
        await acceptedClaim;
        let failure: unknown;
        const settled = attaching.catch(error => { failure = error; });
        await vi.advanceTimersByTimeAsync(61_000);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain("reconciliation_expired");
        vi.useRealTimers();
        await settled;
        await bundle.transport.close();
        releaseClaim();
        await Promise.resolve();
        expect(routeRuns).toEqual([identity.runId]);
      } else if (mode === "claim cancellation") {
        await vi.waitFor(() => expect(claimAccepted).toBe(true));
        const closing = bundle.transport.close();
        expect(closeCheckpoint).toBe(0);
        releaseClaim();
        await expect(attaching).rejects.toThrow("closed");
        await closing;
      } else if (mode === "unavailable" || mode === "relaunched incompatible build" || mode === "expired ticket" || mode === "late claim reply" || mode === "resume no cleanup callback" || mode === "early claim expired") {
        await expect(attaching).rejects.toThrow(mode === "unavailable" || mode === "relaunched incompatible build" ? "reuse_unavailable" : mode === "resume no cleanup callback" ? "released_cleanup_unavailable" : "reconciliation_expired");
        expireClock?.mockRestore(); expireClock = undefined;
        await bundle.transport.close();
      } else await attaching;
      expect(new Set(claimTicketDigests).size).toBe(1);
      if (mode === "relaunched incompatible build") {
        expect(pair.resume).toHaveBeenCalledOnce();
        expect(authority!.store.state.identity.runId).toBe(identity.runId);
        return;
      }
      if (["unavailable", "claim cancellation", "expired ticket", "late claim reply", "held past deadline", "resume no cleanup callback",
        "early claim abandoned", "early claim cancellation", "early claim expired", "early claim stale ticket"].includes(mode)) {
        expect(pair.resume).toHaveBeenCalledOnce();
        expect(authority!.store.state.identity.runId).toBe(identity.runId);
        expect(launch).toHaveBeenCalledOnce();
        expect(closeCheckpoint).toBe(1);
        expect(handle!.isExitConfirmed?.()).toBe(true);
        expect(intervals.size).toBe(0);
        return;
      }
      expect(pair.resume).toHaveBeenCalledTimes(mode === "lost claim reply" || mode === "relaunched flush retry" ? 2 : 1);
      if (mode === "cache adoption" || mode === "acpx cache adoption" || mode === "acpx relaunched adoption" || mode === "late wire close") {
        expect(routeRuns.filter(runId => runId === identity.runId)).toHaveLength(2);
      }
      if (mode === "late wire close") {
        deliverOldClose();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(authority!.activeRunnerConnectionCount()).toBe(1);
      }
      expect(routeRuns).toContain(identity.runId);
      expect((await read(runnerFile)).runId).toBe(claimantRunId);
      expect(launch).toHaveBeenCalledOnce();
      await complete();
      const nextSource = structuredClone(authority!.store.state.identity);
      await vi.waitFor(async () => expect(await bundle.transport.release!()).toEqual(nextSource), { timeout: 5_000 });
      expect(intervals.size).toBe(0);
      await bundle.transport.close();
      expect(closeCheckpoint).toBe(1);
      expect(handle!.isExitConfirmed?.()).toBe(true);
    } finally {
      if (mode === "held past deadline") vi.useRealTimers();
      expireClock?.mockRestore(); releaseClaim(); finishMeasuredTurn(); deliverOldClose();
      try {
        for (const socket of sockets) socket.close();
        await relaunchFixture?.close();
        await fixture.close();
        await bundle.transport.close().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      } finally {
        for (const timer of intervals) originalClear(timer as ReturnType<typeof setInterval>);
        armInterval.mockRestore(); clearInterval.mockRestore();
      }
    }
  }, 30_000);

it.skipIf(process.platform === "win32")(
  "closes a claimed adopted released remote runner cleanly when drain and suspension exceed the local 10s close grace",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-remote-adopted-close-"));
    const listener = createServer();
    await new Promise<void>(resolveListen => listener.listen(0, "127.0.0.1", resolveListen));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected release/resume listener");
    const port = address.port;
    await new Promise<void>(resolveClose => listener.close(() => resolveClose()));
    const binary = defaultCapabilityRunnerdBinary();
    const runnerFile = join(root, "runner", "runner-state.json");
    const identity = {
      runnerInstanceId: "runner-remote-adopted-close",
      environmentLeaseId: "lease-remote-adopted-close",
      runId: "run-remote-adopted-close-source",
      normalizedSessionId: "session-remote-adopted-close",
      turnId: "turn-remote-adopted-close-source",
      itemId: "item-remote-adopted-close-source",
    };
    let handle: RunnerProcessHandle | null = null;
    const sockets = new Set<PrpWireConnection>();
    let authority: DurablePrpControlPlane | null = null;
    let claimantRunId: string = identity.runId;
    let adopting = false;
    let delayCloseCommands = false;
    let activeDelayedCommandType: "runner.drain" | "runner.suspend" | null = null;
    const delayedCommandTypes: Array<"runner.drain" | "runner.suspend"> = [];
    let closeCheckpointSettlement: "settled" | "unsettled" | null = null;
    const fixture = createPrivateHostControlFixture();

    const launch = vi.fn((spec: Parameters<typeof fixture.launch>[0]) => {
      if (handle) throw new Error("unexpected relaunch");
      handle = fixture.launch(spec);
      return handle;
    });
    const registration = async (core: DurablePrpControlPlane) => {
      authority = core;
      if (adopting) {
        const queueCommand = core.queueCommand.bind(core);
        vi.spyOn(core, "queueCommand").mockImplementation((type, ...rest) => {
          if (delayCloseCommands && (type === "runner.drain" || type === "runner.suspend")) {
            activeDelayedCommandType = type;
            try {
              return queueCommand(type, ...rest);
            } finally {
              activeDelayedCommandType = null;
            }
          }
          return queueCommand(type, ...rest);
        });
      }
      let socket: PrpWireConnection | null = null;
      return {
        connection: {
          mode: "listen" as const,
          listenAddress: "0.0.0.0" as const,
          listenPort: port,
          listenPath: `/api/runner/v1/connect/${identity.runId}`,
        },
        activate: async () => {
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            let candidate: PrpWireConnection;
            try {
              candidate = await nativeWire(port, `/api/runner/v1/connect/${identity.runId}`);
            } catch {
              await new Promise(resolveWait => setTimeout(resolveWait, 10));
              continue;
            }
            let holdUntilMs = 0;
            let sendChain = Promise.resolve();
            const wrapped: PrpWireConnection = adopting
              ? {
                  sendJson: (value) => {
                    if (activeDelayedCommandType !== null) {
                      delayedCommandTypes.push(activeDelayedCommandType);
                      holdUntilMs = Math.max(holdUntilMs, Date.now() + 5_500);
                    }
                    const targetMs = holdUntilMs;
                    if (targetMs <= Date.now()) {
                      candidate.sendJson(value);
                      return;
                    }
                    sendChain = sendChain.then(async () => {
                      const remaining = targetMs - Date.now();
                      if (remaining > 0) await new Promise(resolveWait => setTimeout(resolveWait, remaining));
                      candidate.sendJson(value);
                    });
                  },
                  close: () => candidate.close(),
                  onJson: (receive) => candidate.onJson(receive),
                  onClose: (close) => candidate.onClose(close),
                }
              : candidate;
            sockets.add(wrapped);
            socket = wrapped;
            const attachment = core.attachWireConnection(wrapped);
            await vi.waitFor(() => expect(attachment.isAuthenticated()).toBe(true), { timeout: 5_000 });
            return;
          }
          throw new Error("Fixture source authentication timed out");
        },
        checkpoint: async (settlement: "settled" | "unsettled") => {
          closeCheckpointSettlement = settlement;
        },
        release: async () => {
          socket?.close();
        },
      };
    };
    const pair = {
      release: vi.fn(async (source: typeof identity) => {
        const state = await read(runnerFile);
        const result = await fixture.request({
          op: "park",
          id: parkId(source),
          identity: source,
          lastControllerCommandSeq: state.lastControllerCommandSeq,
          ackedSourceSeq: state.ackedSourceSeq,
        });
        if (result.status !== "parked") throw new Error("Fixture park receipt unavailable");
      }),
      resume: vi.fn(async (source: typeof identity, bootstrapTicket: string): Promise<RunnerReleaseResumeOutcome> => {
        const result = await fixture.request({ op: "claim", id: `claim_${parkId(source)}`, parkId: parkId(source), bootstrapTicket });
        return result.status === "claimed" ? "resumed" : "unavailable";
      }),
    };
    const prepareLaunch = async (input: RunnerProviderLaunchRequirements) => ({
      configurationId: `fixture-${input.identity.runId}`,
      requirementsDigest: runnerLaunchRequirementsDigest(input),
      provider: createRunnerProviderLaunch(input, {
        options: { codexArgs: fakeCodexArgs(root) },
        root,
        cwd: root,
        codexHome: root,
        codexCommand: fakeCodex,
        providerNodeCommand: process.execPath,
        opencodeProxyPath: "",
        acpxSidecarPath: "",
      }),
    });
    let bundle = createCapabilityRunnerdCodexTransport({
      runnerBinary: binary,
      runnerArtifact: readRunnerdArtifactBinding(binary),
      stateDirectory: root,
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(root),
      prpIdentity: identity,
      get authorityRunId() { return claimantRunId; },
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      runnerProcessLauncher: launch,
      controlPlaneRegistration: registration,
      releaseResume: pair,
      prepareLaunch,
    });
    try {
      const opened = await bundle.transport.request("thread/start", { cwd: root, dynamicTools: [] });
      const original = opened.thread as { id: string; sessionId: string; providerIdentity?: PersistedHarnessSession["providerIdentity"] };
      const threadId = String(original.id);
      const terminal = (async () => {
        for await (const event of bundle.transport.notifications()) {
          if (event.method === "turn/completed") return;
        }
      })();
      await bundle.transport.request("turn/start", { input: [{ type: "text", text: "Complete turn" }] });
      await terminal;
      await vi.waitFor(async () => expect(await bundle.transport.release!()).toEqual(identity), { timeout: 5_000 });
      await vi.waitFor(() => expect(authority?.activeRunnerConnectionCount()).toBe(0));

      claimantRunId = "claimant-remote-adopted-close";
      await bundle.transport.detachControllerForRestart!();
      adopting = true;
      const readRunnerState = vi.fn(async () => {
        await new Promise(resolveWait => setTimeout(resolveWait, 1_500));
        return await read(runnerFile) as Record<string, unknown>;
      });
      const adoptedSignal = vi.fn(() => {
        handle!.child.kill("SIGKILL");
        return true;
      });
      bundle = createCapabilityRunnerdCodexTransport({
        runnerBinary: binary,
        runnerArtifact: readRunnerdArtifactBinding(binary),
        stateDirectory: root,
        codexCommand: fakeCodex,
        codexArgs: fakeCodexArgs(root),
        prpIdentity: identity,
        get authorityRunId() { return claimantRunId; },
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        controlPlaneRegistration: registration,
        releaseResume: { ...pair, releasedSource: identity },
        readRunnerState,
        externallySandboxed: true,
        runnerProcessLauncher: () => { throw new Error("unexpected relaunch during adoption"); },
        prepareLaunch,
        adoptExistingRunner: {
          pid: null,
          processGroupId: null,
          startedAt: null,
          isAlive: () => handle!.isExitConfirmed?.() === false,
          signal: adoptedSignal,
        },
        resumeProviderSession: { driverSessionId: threadId, providerSessionId: original.sessionId, ...(original.providerIdentity ? { providerIdentity: original.providerIdentity } : {}) },
      });
      const driver = new CodexAppServerDriver({
        conversationMode: "direct",
        taskEnvelope: createCodexTaskEnvelope({ objective: "Complete the fixture turn", contractRevision: "fixture", criteria: [] }),
        transportFactory: () => bundle.transport,
        workingDirectoryAuthority: "remote_runner",
        environment: { PAPERCLIP_WORKSPACE_CWD: root },
      });
      const recovered = await driver.recoverSession({
        driverKind: "codex_app_server",
        driverSessionId: threadId,
        providerSessionId: original.sessionId,
        providerIdentity: original.providerIdentity,
        runId: identity.runId,
        normalizedSessionId: identity.normalizedSessionId,
      });
      expect(recovered.recovered, recovered.reason).toBe(true);
      delayCloseCommands = true;
      await recovered.session!.close({ reason: "recovered warm session requires current process configuration" });
      expect(delayedCommandTypes).toEqual(["runner.drain", "runner.suspend"]);
      expect(adoptedSignal).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(handle!.isExitConfirmed?.()).toBe(true), { timeout: 5_000 });
      await fixture.close();
      expect(closeCheckpointSettlement).toBe("settled");
      expect(await read(runnerFile)).toMatchObject({
        lifecycle: "suspended",
        runId: identity.runId,
      });
    } finally {
      for (const socket of sockets) socket.close();
      await fixture.close().catch(() => undefined);
      await bundle.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
