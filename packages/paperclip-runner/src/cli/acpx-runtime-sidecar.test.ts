import { bindAcpxCandidateAdmission } from "../drivers/acpx/candidate-admission.js";
import { toolFileChangesFromAcpContent } from "../tool-file-changes.js";
import { KIMI_DISTRIBUTION_CLOSURE_SHA256 } from "../drivers/acpx/kimi-closure-pins.js";
import { ANTIGRAVITY_DISTRIBUTION_PINS } from "../drivers/acpx/generated-profiles.js";
import { assertSemanticInputJsonBounds } from "../contracts/semantic-input-bounds.js";
import { canonicalNativeRuntimeContextDigest } from "../contracts/runtime-context.js";
import { acpxProfileActivity } from "../drivers/acpx/profile-activity.js";
import { createCursorTaskSubagentTracker, cursorDelegationId } from "../drivers/acpx/cursor-extensions.js";
import { redactObservabilityDiagnostic } from "../drivers/agent-observability.js";
import { appendSemanticToolReceipt, readNativeSemanticReceipt, semanticInputSha256 } from "../drivers/semantic-tool-receipt.js";
import { startRunnerToolBridge, type RunnerToolCall } from "../drivers/runner-tool-bridge.js";
import { CLAUDE_TOOL_USE_META_KEY, ClaudeToolUseAdmission } from "../drivers/acpx/claude-tool-use-admission.js";
import { validatePrpStructuredRunResult } from "../protocol/replay-contract.js";
import { resolveCompletionContinuation } from "../drivers/completion-continuation.js";
import { acpxUsageEstimateNotice, persistedAcpxTurnUsage, persistedCursorUsageNotice, qualifiedAcpxUsageBreakdown } from "../drivers/acpx/usage-accounting.js";
import { stripTypeScriptTypes } from "node:module";
import { cursorPlanToolIdentity, cursorToolIdentity } from "../drivers/acpx/cursor-plan-tool-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createAcpxSidecarHostEnvironment, createSanitizedAcpxSpawnInput } from "../drivers/acpx/environment.js";
import { createKimiMessageProjection } from "../drivers/acpx/kimi-message-boundary.js";
import { classifyClaudeStatusBanner, createClaudeCompactionTracker } from "../drivers/acpx/claude-status-banners.js";
import { acpxGoalProjection } from "../drivers/acpx/session-goals.js";
import {
  ACPX_STALLED_TOOL_ERROR_CODE,
  createAcpxStalledToolWatchdog,
  type AcpxStalledToolTrip,
  type AcpxStalledToolWatchdog,
} from "../drivers/acpx/stalled-tool-watchdog.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeRequest, SidecarProcess } from "../test-support/acpx-sidecar-process.js";

describe("live sidecar pending request snapshots", () => {
  it("preserves explicit turn cost through the sidecar's closed usage projection", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("function safeUsage(");
    const end = source.indexOf("function safeOutput(", start);
    const project = new Function("record", "qualifiedAcpxUsageBreakdown", "initializedAgent", "safeText", "text",
      `${stripTypeScriptTypes(source.slice(start, end))}; return safeUsage;`)(
      (value: unknown) => value && typeof value === "object" ? value : {}, qualifiedAcpxUsageBreakdown, "grok",
      (value: string) => value, (value: unknown) => typeof value === "string" ? value : "",
    );
    expect(project({ amount: 0.336842, currency: "USD", basis: "turn", rawSecret: "excluded" }, null)).toEqual({
      cost: { amount: 0.336842, currency: "USD", basis: "turn" }, breakdown: null,
    });
    expect(project({ amount: 0.7, currency: "USD" }, null)).toEqual({ cost: { amount: 0.7, currency: "USD" }, breakdown: null });
    expect(project(undefined, null)).toEqual({ cost: null, breakdown: null });
  });

  it("attests current callback identities after the live status barrier without exposing forms", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf('  if (request.command === "session.snapshot") {');
    const end = source.indexOf('  if (request.command === "session.goal.get") {', start);
    expect(start).toBeGreaterThan(0);
    const inputs = new Map([['input-1', { turnId: 'turn-1', questionSet: { private: 'hidden form' } }]]);
    const permissions = new Map([['permission-1', { turnId: 'turn-1', normalized: { private: 'hidden permission' } }]]);
    const host = { identity: () => 'identity', binding: () => 'binding' };
    const readStatus = vi.fn(async () => {
      inputs.delete('input-1');
      inputs.set('input-2', { turnId: 'turn-1', questionSet: { private: 'new hidden form' } });
      return { live: true };
    });
    const run = new Function('requireHost', 'readSidecarHostStatusWithin', 'sanitizeRuntimeStatus', 'acpxProviderSessionIdentity', 'inputs', 'permissions', `
      const request={command:"session.snapshot"}, tools=new Map(), runId="run-1", turnId="turn-1", sequence=7;
      ${stripTypeScriptTypes(`async function readSnapshot() { ${source.slice(start, end)} }`)}
      return readSnapshot;
    `)(() => host, readStatus, (value: unknown) => value, () => ({ kind: 'acpx' }), inputs, permissions);
    const snapshot = await run();
    expect(readStatus).toHaveBeenCalledExactlyOnceWith(host);
    expect(snapshot).toMatchObject({ runId: 'run-1', turnId: 'turn-1', pendingRuntimeRequests: [
      { requestId: 'input-2', type: 'input', turnId: 'turn-1' },
      { requestId: 'permission-1', type: 'permission', turnId: 'turn-1' },
    ] });
    expect(JSON.stringify(snapshot)).not.toContain('hidden');
  });

  it("rejects the snapshot when its provider status cannot be verified", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf('  if (request.command === "session.snapshot") {');
    const end = source.indexOf('  if (request.command === "session.goal.get") {', start);
    const run = new Function('requireHost', 'readSidecarHostStatusWithin', 'sanitizeRuntimeStatus', `
      const request={command:"session.snapshot"};
      ${stripTypeScriptTypes(`async function readSnapshot() { ${source.slice(start, end)} }`)}
      return readSnapshot;
    `)(() => ({}), async () => { throw new Error('provider process lost'); }, (value: unknown) => value);
    await expect(run()).rejects.toThrow('provider process lost');
  });
});

import { deliverAcpxResponse } from "../drivers/acpx/response-delivery.js";
import { normalizeAcpxPermission } from "../drivers/acpx/acp-permission-adapter.js";
import { ACPX_CAPABILITY_PROFILES } from "../drivers/acpx/capability-profiles.js";
import { readGeneratedAcpxBackgroundTasks } from "../drivers/acpx/generated-sidecar-contract.js";
import { resolveQualifiedAcpxProfile } from "../drivers/acpx/qualified-profiles.js";
import { ACPX_SIDECAR_PROTOCOL_VERSION, ACPX_SIDECAR_MAX_FRAME_BYTES, stringifyAcpxSidecarFrame, parseAcpxSidecarRequest, record, text } from "../drivers/acpx/sidecar-protocol.js";
import { createGrokSubagentLineageTracker } from "../grok-subagent-lineage.js";
import { acpxOpaqueToolItemId } from "../claude-subagent-lineage.js";
import { boundedAcpMeta, canonicalProviderEventsFromAcpxRuntimeEvent, createGrokMessageNormalizer } from "../provider-events.js";
import { createPiMessageProjection } from "../drivers/acpx/pi-message-projection.js";
import { createCopilotToolEvidence } from "../drivers/acpx/copilot-tool-evidence.js";
import { createCursorToolEvidence } from "../drivers/acpx/cursor-tool-evidence.js";
import { validateAcpxRichEvent } from "../drivers/acpx/profile-extensions.js";
import {
  awaitSidecarCleanupWithin,
  boundedIdentity,
  closeActiveSidecarHostWithin,
  closeSidecarHostForCommand,
  combineSidecarAdmissionCleanups,
  combineSidecarHostCleanups,
  hasSidecarSessionOwnership,
  observeSidecarCleanupWithin,
  parseAcpxRunAttachment,
  readSidecarHostStatusWithin,
  recoverAndCombineSidecarHostCleanup,
  recoverSidecarHostCleanup,
  reportAuthoritativeSidecarHostCleanupFailure,
  requireSidecarCommandHost,
  verifyOpenedAcpxSidecarHost,
} from "./acpx-sidecar-lifecycle.js";

const children = new Set<SidecarProcess>();

function startSidecar(): SidecarProcess {
  const sidecar = new SidecarProcess();
  children.add(sidecar);
  return sidecar;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([...children].map((child) => child.close()));
  children.clear();
});

describe("qualified ACPX runtime sidecar", () => {
  it.each(["snapshot", "unavailable", "oversized", "payload-under-limit", "payload-limit", "payload-over-limit"])("emits the real completed terminal with optional goal observation: %s", async mode => {
    const root = mkdtempSync(join(tmpdir(), "acpx-terminal-goal-"));
    const loader = join(root, "provider-loader.mjs"), host = join(root, "terminal-host.mjs");
    const baseHost = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    const capability = { version: 1, controlMethod: "_session/goal", actions: ["set", "clear"] as Array<"set" | "clear"> };
    const goal = { objective: mode === "oversized" ? "x".repeat(ACPX_SIDECAR_MAX_FRAME_BYTES) : "Retain the completed goal",
      status: "paused" as const, iterations: 1, lastReason: "Unicode é🙂, quote \" and slash \\ and newline\n" };
    if (mode.startsWith("payload-")) {
      const bytes = Buffer.byteLength(JSON.stringify({status:"completed", goalAtTerminal:{
        ...acpxGoalProjection(capability, goal, false), providerRevision:1 }}));
      const offset = mode === "payload-under-limit" ? -1 : mode === "payload-over-limit" ? 1 : 0;
      goal.lastReason += "x".repeat(256 * 1024 + offset - bytes);
    }
    writeFileSync(host, `import { AcpxRuntimeHost as BaseHost } from ${JSON.stringify(baseHost)};
      export class AcpxRuntimeHost extends BaseHost {
        static async open(options) { const host = await BaseHost.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        goalCapability() { return ${JSON.stringify(capability)}; }
        goalSnapshot() {
          if (${JSON.stringify(mode)} === "unavailable") throw new Error("goal observation unavailable");
          return ${JSON.stringify(goal)};
        }
        startTurn({ requestId }) { return { requestId, promptStarted: Promise.resolve(),
          result: Promise.resolve({ status: "completed" }), events: (async function* () {})() }; }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module";
      import { pathToFileURL } from "node:url";
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return { url: pathToFileURL(${JSON.stringify(host)}).href, shortCircuit: true };
        return next(specifier, context);
      } });`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = (id:number, command:string, params:Record<string,unknown>) => sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"terminal-goal-session",permissionMode:"deny-all",systemInstructions:"Complete the local fixture turn.",tools:[]});
      expect(await sidecar.next(frame=>frame.id === 2)).toMatchObject({ok:true});
      send(3,"run.attach",{runId:"terminal-goal-run",catalogRevision:1,tools:[]});
      expect(await sidecar.next(frame=>frame.id === 3)).toMatchObject({ok:true});
      send(4,"turn.start",{turnId:"terminal-goal-turn",message:"Complete the fixture turn."});
      expect(await sidecar.next(frame=>frame.id === 4)).toMatchObject({ok:true});
      const terminal = await sidecar.next(frame=>frame.eventType === "runtime.turn_terminal");
      expect(terminal).toMatchObject({runId:"terminal-goal-run",turnId:"terminal-goal-turn",payload:{status:"completed"}});
      const payload = terminal.payload as Record<string,unknown>;
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(256 * 1024);
      if (mode === "snapshot" || mode === "payload-limit" || mode === "payload-under-limit") {
        expect(payload.goalAtTerminal).toMatchObject({schema:"paperclip.session_goal.snapshot.v1",workingNow:false,
          sessionGoals:{availability:"available"},goal:{objective:"Retain the completed goal",status:"paused",workingNow:false}});
        if (mode === "payload-limit") expect(Buffer.byteLength(JSON.stringify(payload))).toBe(256 * 1024);
        if (mode === "payload-under-limit") expect(Buffer.byteLength(JSON.stringify(payload))).toBe(256 * 1024 - 1);
        send(5,"session.goal.get",{});
        const observed = await sidecar.next(frame=>frame.id === 5);
        expect(observed.ok).toBe(true);
        const {providerRevision:_terminalRevision,...atTerminal} = payload.goalAtTerminal as Record<string,unknown>;
        const {providerRevision:_readRevision,...ordinary} = observed.result as Record<string,unknown>;
        expect(atTerminal).toEqual(ordinary);
      } else {
        expect(payload).toEqual({status:"completed"});
      }
      send(6,"session.snapshot",{});
      expect(await sidecar.next(frame=>frame.id === 6)).toMatchObject({ok:true,result:{runId:"terminal-goal-run",turnId:null}});
      expect(sidecar.pending(frame=>frame.eventType === "runtime.turn_terminal")).toBe(0);
    } finally {await sidecar.close();children.delete(sidecar);rmSync(root,{recursive:true,force:true});}
  }, 15_000);

  it("gives native Claude HTTP tools the Runner lease budget without changing sibling providers", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("        environment:");
    const end = source.indexOf("        expectedIdentity:", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const create = new Function("process", "params", "createAcpxSidecarHostEnvironment", `return ({ ${source.slice(start, end)} }).environment;`);
    const original = { MCP_TOOL_TIMEOUT: "1000", ANTHROPIC_API_KEY: "selected-key", UNRELATED_SECRET: "private" };
    const claude = create({ env: original }, { agent: "claude", normalizedSessionId: "session" }, createAcpxSidecarHostEnvironment);
    expect(createSanitizedAcpxSpawnInput(claude, "claude").env).toMatchObject({ MCP_TOOL_TIMEOUT: "3600000", ANTHROPIC_API_KEY: "selected-key" });
    expect(createSanitizedAcpxSpawnInput(claude, "claude").env).not.toHaveProperty("UNRELATED_SECRET");
    expect(original.MCP_TOOL_TIMEOUT).toBe("1000");
    const codex = create({ env: original }, { agent: "codex", normalizedSessionId: "session" }, createAcpxSidecarHostEnvironment);
    expect(codex).toBe(original);
    expect(createSanitizedAcpxSpawnInput(codex, "codex").env).not.toHaveProperty("MCP_TOOL_TIMEOUT");
  });

  it("projects the actual sidecar terminal diagnostic block without authoritative accounting", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("      try {", source.indexOf("      const usageAfter = await readSidecarHostStatusWithin(activeHost);"));
    const end = source.indexOf("      const usage = persistedAcpxTurnUsage(", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const emitted: unknown[] = [];
    const project = new Function("acpxProfileActivity", "validateAcpxRichEvent", "emit", "usageBefore", "usageAfter", "agent", `
      const currentTurnId="turn", runtimeTurn={requestId:"request-1"}, openParams={agent}, activity=acpxProfileActivity(agent);
      ${stripTypeScriptTypes(source.slice(start, end))}
    `).bind(null, acpxProfileActivity, validateAcpxRichEvent, (...args: unknown[]) => emitted.push(args));
    const before = { requestTokenUsage: {} };
    const after = { lastRequestId: "request-1", requestTokenUsage: {}, cursorPromptReceipt: {
      request_id: "request-1", receipt: {
        schema: "paperclip.cursor.native-usage.v1", source: "native_turn_ended", promptId: "12345678-1234-1234-1234-123456789abc", completeness: "partial",
        reasons: ["native_counter_semantics_unverified"], observations: [], limits: { maxObservations: 64, maxInvocations: 64, maxBytes: 16384 }, truncated: false,
      },
    } };
    project(before, after, "cursor");
    expect(emitted).toEqual([["runtime.rich_event", expect.objectContaining({ eventType: "provider.notice.recorded", payload: expect.objectContaining({ category: "cursor_native_usage_observed" }) }), "turn"]]);
    emitted.length = 0;
    for (const agent of ["copilot", "pi", "codex"]) project(before, after, agent);
    project(after, after, "cursor");
    project(before, { ...after, lastRequestId: "stale" }, "cursor");
    expect(emitted).toEqual([]);
  });

  it("emits only runtime.rich_event for tracked Cursor task calls in the sidecar without duplicate runtime.event", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("function createRuntimeEventStep(");
    const end = source.indexOf("/** Turns whose native plan approval", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const emitted: Array<{ kind: string; event: Record<string, unknown>; turnId: string }> = [];
    const buildStep = new Function(
      "initializedAgent", "openParams", "acpxProfileActivity", "createAcpxToolEventNormalizer",
      "createCursorTaskSubagentTracker", "claudeHookCanonicalEvent", "validateAcpxRichEvent",
      "sanitizeRuntimeEvent", "withSidecarToolDetail", "boundRuntimeEventForNormalization",
      "toolUseAdmission", "emit",
      `${stripTypeScriptTypes(source.slice(start, end))}; return createRuntimeEventStep;`,
    );
    const createStep = buildStep(
      "cursor", { agent: "cursor" }, acpxProfileActivity, () => (e: unknown) => e,
      createCursorTaskSubagentTracker, () => null, validateAcpxRichEvent,
      (e: unknown) => e, (e: unknown) => e, (e: unknown) => e,
      null,
      (kind: string, event: Record<string, unknown>, turnId: string) => emitted.push({ kind, event, turnId }),
    );
    const step = createStep("turn-1");
    const toolCallId = "0_tool_57cf4165-6295-4ada-b751-5588de3fb";
    step.accept({
      type: "tool_call", tag: "tool_call", toolCallId,
      title: "Task: Read alpha.txt", status: "pending",
      rawInput: { _toolName: "task", description: "Read alpha.txt", prompt: "Read alpha.txt" },
    });
    step.accept({ type: "tool_call", tag: "tool_call_update", toolCallId, status: "in_progress" });
    step.accept({
      type: "tool_call", tag: "tool_call_update", toolCallId, status: "completed",
      rawOutput: { durationMs: 31898, isBackground: false },
    });
    step.accept({
      type: "tool_call", tag: "tool_call", toolCallId: "read-1",
      title: "Read alpha.txt", status: "pending",
      rawInput: { _toolName: "read_file", path: "alpha.txt" },
    });
    expect(emitted.map((entry) => [entry.kind, entry.event.eventType ?? entry.event.toolCallId])).toEqual([
      ["runtime.rich_event", "delegation.started"],
      ["runtime.rich_event", "delegation.updated"],
      ["runtime.rich_event", "delegation.completed"],
      ["runtime.event", "read-1"],
    ]);
    expect(emitted[0]!.event.itemId).toBe(cursorDelegationId(toolCallId));
  });

  it("suppresses Grok subagent wait runtime.event rows, keeps shell waits, and deduplicates identical delegation updates in the sidecar", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("function createRuntimeEventStep(");
    const end = source.indexOf("/** Turns whose native plan approval", start);
    const withIdentityStart = source.indexOf("function withDelegationIdentity(");
    const withIdentityEnd = source.indexOf("\nlet cachedWorkspaceRoots", withIdentityStart);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    expect(withIdentityStart).toBeGreaterThan(0); expect(withIdentityEnd).toBeGreaterThan(withIdentityStart);
    const emitted: Array<{ kind: string; event: Record<string, unknown>; turnId: string }> = [];
    const buildStep = new Function(
      "initializedAgent", "openParams", "acpxProfileActivity", "createAcpxToolEventNormalizer",
      "createGrokMessageNormalizer", "createGrokSubagentLineageTracker", "grokSubagents",
      "createCursorTaskSubagentTracker", "claudeHookCanonicalEvent", "validateAcpxRichEvent",
      "sanitizeRuntimeEvent", "withSidecarToolDetail", "boundRuntimeEventForNormalization",
      "boundedAcpMeta", "canonicalProviderEventsFromAcpxRuntimeEvent", "acpxOpaqueToolItemId",
      "stableProviderIdentity", "toolUseAdmission", "emit",
      `${stripTypeScriptTypes(source.slice(withIdentityStart, withIdentityEnd))}\n${stripTypeScriptTypes(source.slice(start, end))}; return createRuntimeEventStep;`,
    );
    const createStep = buildStep(
      "grok", { agent: "grok" }, acpxProfileActivity, () => (e: unknown) => e,
      createGrokMessageNormalizer, createGrokSubagentLineageTracker, null,
      createCursorTaskSubagentTracker, () => null, validateAcpxRichEvent,
      (e: unknown) => e, (e: unknown) => e, (e: unknown) => e,
      boundedAcpMeta, canonicalProviderEventsFromAcpxRuntimeEvent, acpxOpaqueToolItemId,
      (id: string) => id, null,
      (kind: string, event: Record<string, unknown>, turnId: string) => emitted.push({ kind, event, turnId }),
    );
    const step = createStep("turn-1");
    step.accept({
      type: "tool_call", tag: "tool_call", toolCallId: "call-spawn-1",
      title: "spawn_subagent", status: "pending",
      rawInput: { subagent_type: "explore", description: "Read alpha", background: true },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    // Synthetic subagent_spawned update between parent text chunks does not split the parent messageId.
    step.accept({ type: "text_delta", text: "Checking " });
    step.accept({
      type: "tool_call", tag: "tool_call_update", toolCallId: "call-spawn-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-spawn-1",
          childSessionId: "sub-alpha",
          event: "spawned",
          model: "grok-4.7",
        },
      },
    });
    step.accept({ type: "text_delta", text: "alpha..." });
    // Identical background launch update is deduplicated.
    step.accept({
      type: "tool_call", tag: "tool_call_update", toolCallId: "call-spawn-1",
      status: "completed",
      rawOutput: { type: "Text", text: "Subagent started in background.\nsubagent_id: sub-alpha" },
    });
    // Subagent-only get_command_or_subagent_output suppresses runtime.event and settles delegation.
    step.accept({
      type: "tool_call", tag: "tool_call", toolCallId: "call-wait-sub",
      title: "get_command_or_subagent_output", status: "pending",
      rawInput: { task_ids: ["sub-alpha"] },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });
    step.accept({
      type: "tool_call", tag: "tool_call_update", toolCallId: "call-wait-sub",
      title: "multi-wait (wait_all)", status: "completed",
      rawOutput: {
        type: "TaskOutput",
        MultiResult: {
          mode: "wait_all",
          results: [{ task_id: "sub-alpha", status: "completed", output: "ALPHA_42\n<subagent_meta>id=sub-alpha</subagent_meta>" }],
        },
      },
    });
    // Non-subagent shell command wait keeps its runtime.event rows.
    step.accept({
      type: "tool_call", tag: "tool_call", toolCallId: "call-wait-cmd",
      title: "get_command_or_subagent_output", status: "pending",
      rawInput: { task_id: "cmd-1" },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });

    expect(emitted.map((entry) => [entry.kind, entry.event.eventType ?? entry.event.toolCallId ?? entry.event.type])).toEqual([
      ["runtime.event", "call-spawn-1"],
      ["runtime.rich_event", "delegation.started"],
      ["runtime.event", "text_delta"],
      ["runtime.rich_event", "delegation.updated"],
      ["runtime.event", "text_delta"],
      ["runtime.rich_event", "delegation.completed"],
      ["runtime.event", "call-wait-cmd"],
    ]);
    expect(emitted[2]!.event.messageId).toBe(emitted[4]!.event.messageId);
    expect(emitted[3]!.event.payload).toMatchObject({
      children: [{ model: "grok-4.7" }],
    });
    expect(emitted[5]!.event.payload).toMatchObject({
      status: "completed",
      children: [{ model: "grok-4.7", result: "ALPHA_42" }],
    });
  });

  it.each(["projection", "validation", "emission"])("preserves standard usage when optional Cursor notice %s fails", async failure => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("    try {\n      const usageAfter = await readSidecarHostStatusWithin(activeHost);");
    const end = source.indexOf("    terminal = openParams ? acpxTerminalResult(", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const emitted: unknown[] = [], diagnostics: unknown[] = [];
    const after = { lastRequestId: "request-1", requestTokenUsage: { "prompt-1": { input_tokens: 12, output_tokens: 3 } } };
    const project = new Function("readSidecarHostStatusWithin", "persistedCursorUsageNotice", "persistedAcpxTurnUsage", "acpxUsageEstimateNotice", "validateAcpxRichEvent", "emit", "diagnostic", `
      return (async () => {
        const activeHost={}, currentTurnId="turn", runtimeTurn={requestId:"request-1"}, openParams={agent:"cursor"}, activity={usageNotice:persistedCursorUsageNotice};
        const usageBefore={requestTokenUsage:{}}, sanitizeRuntimeEvent=value=>value, safeMessage=()=>"fixture error";
        ${stripTypeScriptTypes(source.slice(start, end))}
      })();
    `);
    await project(async () => after,
      () => { if (failure === "projection") throw new Error("optional projection failed"); return { eventType: "provider.notice.recorded" }; },
      persistedAcpxTurnUsage, acpxUsageEstimateNotice,
      () => { if (failure === "validation") throw new Error("optional validation failed"); },
      (type: string, payload: unknown, turn: string) => {
        if (type === "runtime.rich_event" && failure === "emission") throw new Error("optional emission failed");
        emitted.push([type, payload, turn]);
      },
      (...args: unknown[]) => diagnostics.push(args),
    );
    expect(emitted).toEqual([["runtime.event", expect.objectContaining({ tag: "usage_update", breakdown: expect.objectContaining({ inputTokens: 12, outputTokens: 3 }) }), "turn"]]);
    expect(diagnostics).toEqual([]);
  });

  it.each(["codex", "claude", "grok", "pi", "copilot", null])("preserves existing non-Cursor sidecar identity policy: %s", agent => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("function stableProviderIdentity(");
    const stable = new Function("createHash", "acpxProfileActivity", "openParams", "initializedAgent", `${stripTypeScriptTypes(source.slice(start, source.indexOf("\nfunction canonicalJson", start)))}; return stableProviderIdentity;`)(createHash, acpxProfileActivity, agent ? { agent } : null, null);
    for (const kind of ["tool", "message"]) {
      for (const raw of ["safe-tool", "tool/1", "native\u0080tool", "native\u0085tool", "native\u009ftool", "x".repeat(161)]) {
        expect(stable(raw, kind)).toBe(raw);
      }
      for (const raw of ["native\u0000tool", "native\u007ftool", "x".repeat(241)]) {
        const expected = `acpx-${kind}-${createHash("sha256").update("paperclip.acpx.provider-identity.v1\0").update(kind).update("\0").update(raw).digest("hex")}`;
        expect(stable(raw, kind)).toBe(expected);
      }
    }
  });
  it.each(["tool-first", "permission-first"])("uses the same Cursor identity in actual sidecar tool and pending permission paths: %s", async order => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const identityStart = source.indexOf("function stableProviderIdentity(");
    const stableIdentity = new Function("createHash", "acpxProfileActivity", "openParams", "initializedAgent", `${stripTypeScriptTypes(source.slice(identityStart, source.indexOf("\nfunction canonicalJson", identityStart)))}; return stableProviderIdentity;`)(createHash, acpxProfileActivity, { agent: "cursor" }, "cursor");
    const boundStart = source.indexOf("function boundRuntimeEventForNormalization(");
    const bound = new Function("boundedOptionalText", "stableProviderIdentity", "safeAcpxLocations", "openParams", "safeOutput",
      "toolFileChangesFromAcpContent", "sidecarWorkspaceRoots",
      `${stripTypeScriptTypes(source.slice(boundStart, source.indexOf("\nfunction sanitizeRuntimeEvent", boundStart)))}; return boundRuntimeEventForNormalization;`)(
      (value: unknown, fallback: string, max: number) => typeof value === "string" ? value.slice(0, max) : fallback,
      stableIdentity, () => [], null, () => ({ output: null, outputBytes: 0, outputTruncated: false, outputDigest: null }),
      toolFileChangesFromAcpContent, () => [],
    );
    const start = source.indexOf("  const { signal } = context;", source.indexOf("async function waitForPermission"));
    const end = source.indexOf("\nasync function waitForInput", start);
    const observedIds: string[] = [];
    for (const rawId of ["native\u0000tool", "native\u007ftool", "native\u0085tool", "tool/1", "x".repeat(161), "safe-tool-1"]) {
      const permissions = new Map<string, any>(); const emitted: any[] = []; const notices: any[] = [];
      const evidence = createCursorToolEvidence({ sessionId: "session", turnId: "turn-1", workingDirectory: "/workspace", active: () => true,
        emit: event => { validateAcpxRichEvent(event); notices.push(event); },
      });
      const wait = new Function("permissions", "normalizeAcpxPermission", "emit", `
        let turnId="turn-1", requestSequence=0; const MAX_PENDING_INPUTS=512, openParams={agent:"cursor"};
        const stableRequestId=()=>"request-1", requireAcpxResponseDelivery=c=>c.responseDelivery;
        return async function(activeTurnId, agent, request, context, toolEvidence) { ${source.slice(start, end)}
      `)(permissions, normalizeAcpxPermission, (_event: string, payload: unknown) => emitted.push(payload));
      const origin = { type: "tool_call", tag: "tool_call", toolCallId: rawId, kind: "execute", status: "pending", rawInput: { command: "printf private-command" } };
      // The sidecar emits this bounded runtime event; Rust applies the opaque
      // execution-ID transform later. The direct TS driver normalizer is not
      // this boundary and has a different fallback policy.
      const activity = bound(origin);
      const native = { sessionId: "session", inferredKind: "execute", raw: { sessionId: "session", toolCall: { toolCallId: rawId, kind: "execute" },
        options: [{ kind: "reject_once", optionId: "native-original-denial", name: "Deny" }],
      } };
      const before = structuredClone(native);
      const abort = new AbortController();
      if (order === "tool-first") evidence.tool(origin);
      const pending = wait("turn-1", "cursor", native, { signal: abort.signal, responseDelivery: Promise.resolve() }, evidence);
      if (order === "permission-first") { expect(notices).toEqual([]); evidence.tool(origin); }
      const projectedId = emitted[0].toolCallId;
      observedIds.push(projectedId);
      expect(projectedId).toBe(activity.toolCallId);
      expect(notices.map(event => Object.fromEntries(event.payload.details.map((field: any) => [field.name, field.value])))).toEqual([
        expect.objectContaining({ stage: "tool", toolCallId: projectedId }),
        expect.objectContaining({ stage: "permission_requested", toolCallId: projectedId, requestId: "request-1" }),
      ]);
      const held = permissions.get("request-1")!;
      const decision = held.normalized.resolve({ action: "decline" });
      held.cleanup(); permissions.delete("request-1"); held.settle(decision);
      await expect(pending).resolves.toEqual({ outcome: "reject_once" });
      expect(native).toEqual(before);
      expect(native.raw.toolCall.toolCallId).toBe(rawId);
      expect(JSON.stringify([activity, emitted, notices])).not.toContain("private-command");
    }
    expect(new Set(observedIds).size).toBe(6);
    expect(observedIds.at(-1)).toBe("safe-tool-1");
  });
  it("emits the native plan tool identity from the actual sidecar input boundary", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("async function waitForExtensionInput(");
    const end = source.indexOf("\nfunction elicitationResponse(", start);
    const code = stripTypeScriptTypes(source.slice(start, end));
    const emitted: any[] = [], inputs = new Map();
    const invoke = new Function("acpxProfileActivity", "requireAcpxResponseDelivery", "emit", "inputs", `
      const turnId="turn", openParams={agent:"cursor"}, initializedAgent="cursor", MAX_PENDING_INPUTS=16;
      let requestSequence=0;
      const stableRequestId=()=>"input-request";
      ${code}
      return waitForExtensionInput;
    `)(acpxProfileActivity, (context: any) => context.responseDelivery, (...args: any[]) => emitted.push(args), inputs);
    const abort = new AbortController();
    const pending = invoke("turn", { method: "cursor/create_plan", details: { toolCallId: "tool with spaces" }, questionSet: { schema: "paperclip.question_set.v1", questions: [] }, cancel: () => ({ cancelled: true }) }, { requestId: 0, signal: abort.signal, responseDelivery: Promise.resolve() });
    expect(emitted).toEqual([["runtime.input_requested", expect.objectContaining({ toolCallId: "tool with spaces", origin: { adapter: "acpx-runtime-sidecar", provider: "cursor", method: "cursor/create_plan" } }), "turn"]]);
    abort.abort(); await expect(pending).resolves.toEqual({ cancelled: true });
    expect(inputs.size).toBe(0);
  });
  it.each(["cursor", "copilot", "pi"])("binds native tool evidence to the active sidecar turn for %s", agent => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("    const activity = acpxProfileActivity(activeAgent);");
    const end = source.indexOf("    let usageBefore:", start);
    expect(start).toBeGreaterThan(0);
    const emitted: unknown[] = [];
    const create = new Function("acpxProfileActivity", "validateAcpxRichEvent", "emit", "agent", `
      const activeHost = { identity: () => ({ backendSessionId: "session" }) };
      let host = activeHost, turnId = "turn", activeCopilotEvidence;
      const currentTurnId = "turn", activeAgent = agent, openParams = { agent, workingDirectory: "/workspace" };
      const diagnostic = () => {};
      ${stripTypeScriptTypes(source.slice(start, end))}
      return { evidence: toolEvidence, retire: () => { turnId = null; } };
    `)(acpxProfileActivity, validateAcpxRichEvent, (...args: unknown[]) => emitted.push(args), agent);
    const tool = { type: "tool_call", tag: "tool_call", toolCallId: "tool", kind: "execute", status: "pending", rawInput: { command: "printf private-value" } };
    create.evidence?.tool(tool);
    expect(emitted).toHaveLength(agent === "pi" ? 0 : 1);
    if (agent !== "pi") expect(emitted[0]).toEqual(["runtime.rich_event", expect.objectContaining({ payload: expect.objectContaining({
      category: `${agent}_tool_evidence_v1`, provenance: expect.objectContaining({ sessionId: "session", turnId: "turn" }),
    }) }), "turn"]);
    expect(JSON.stringify(emitted)).not.toContain("private-value");
    create.retire();
    create.evidence?.tool({ ...tool, tag: "tool_call_update", status: "failed" });
    expect(emitted).toHaveLength(agent === "pi" ? 0 : 1);
  });

  it("captures the actual sidecar bridge's Copilot receipt callback before turn replacement", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("        semanticTools: {");
    const end = source.indexOf("        onGoalUpdate:", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const events: unknown[] = [];
    let active = true;
    const evidence = createCopilotToolEvidence({ sessionId: "session-a", turnId: "turn-a", workingDirectory: "/workspace", active: () => active, emit: event => { validateAcpxRichEvent(event); events.push(event); } });
    const create = new Function("params", "activeCopilotEvidence", "waitForTool", "CLAUDE_TOOL_USE_META_KEY", `return ({ ${source.slice(start, end)} }).semanticTools;`);
    const options = create({ agent: "copilot", tools: [] }, evidence, () => undefined, CLAUDE_TOOL_USE_META_KEY);
    const captured = options.captureSemanticReceipt();
    const receipt = appendSemanticToolReceipt({ tool: "get_task_context", callId: "1", arguments: {} }, { content: [{ type: "text", text: "{}" }] }).receipt;
    captured(receipt);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ payload: { category: "paperclip_semantic_tool_receipt_v2", provenance: { sessionId: "session-a", turnId: "turn-a" } } });
    active = false; captured(receipt); expect(events).toHaveLength(1);
    for (const agent of ["cursor", "codex", "pi"]) expect(create({ agent, tools: [] }, evidence, () => undefined, CLAUDE_TOOL_USE_META_KEY).captureSemanticReceipt).toBeUndefined();
  });

  it("records the actual sidecar bridge's input coercions as runtime diagnostics", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("        semanticTools: {");
    const end = source.indexOf("        onGoalUpdate:", start);
    const diagnostics: Array<[string, string]> = [];
    const create = new Function("params", "activeCopilotEvidence", "waitForTool", "diagnostic", "RUNNER_TOOL_BRIDGE_DIAGNOSTIC_CODE", "CLAUDE_TOOL_USE_META_KEY",
      `return ({ ${source.slice(start, end)} }).semanticTools;`);
    const handler = vi.fn(async () => ({ ok: true }));
    const bridge = await startRunnerToolBridge(create({ agent: "claude", tools: [{ name: "update_task", inputSchema: {
      type: "object", required: ["patch"], properties: { patch: { type: "object" } } } }] }, undefined, handler,
      (code: string, message: string) => diagnostics.push([code, message]), "runner_tool_bridge_diagnostic", CLAUDE_TOOL_USE_META_KEY));
    try {
      const body = await fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_task", arguments: { patch: '{"status":"done"}' } } }) }).then(response => response.json() as Promise<{ result: { isError?: boolean } }>);
      expect(body.result.isError).not.toBe(true);
      expect(handler).toHaveBeenCalledOnce();
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]![0]).toBe("runner_tool_bridge_diagnostic");
      expect(JSON.parse(diagnostics[0]![1])).toMatchObject({ schema: "paperclip.runner.tool-input-coerced/v1", tool: "update_task", paths: ["/patch"] });
    } finally { await bridge.close(); }
  });

  it("keeps a native tool pending through controller downtime without a duplicate side effect", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("        semanticTools: {");
    const end = source.indexOf("        onGoalUpdate:", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const create = new Function("params", "activeCopilotEvidence", "waitForTool", "CLAUDE_TOOL_USE_META_KEY", `return ({ ${source.slice(start, end)} }).semanticTools;`);
    let admitted!: () => void, complete!: (value: unknown) => void;
    const started = new Promise<void>(resolve => { admitted = resolve; });
    const result = new Promise(resolve => { complete = resolve; });
    let signal: AbortSignal | undefined;
    const handler = vi.fn((call: RunnerToolCall) => { signal = call.signal; admitted(); return result; });
    const bridge = await startRunnerToolBridge(create({ agent: "claude", tools: [{ name: "register_deliverable", inputSchema: { type: "object" } }] }, undefined, handler, CLAUDE_TOOL_USE_META_KEY));
    const call = () => fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "saved-call", method: "tools/call", params: { name: "register_deliverable", arguments: {} } }) }).then(response => response.json());
    let first: Promise<any> | undefined;
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      first = call();
      await started;
      await vi.advanceTimersByTimeAsync(125_000);
      expect(signal?.aborted).toBe(false);
      // The same pending invocation can be read again after reconnect. It must
      // share the original result rather than create another external write.
      const duplicate = call();
      complete({ artifactId: "saved-artifact" });
      expect(await first).toMatchObject({ result: { content: [{ text: '{"artifactId":"saved-artifact"}' }] } });
      expect(await duplicate).toEqual(await first);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      complete({ artifactId: "saved-artifact" });
      await first?.catch(() => undefined);
      await bridge.close();
      vi.useRealTimers();
    }
  });

  it.each(["forwarded", "emit-failed"])("binds native v2 receipts to actual sidecar-normalized input: %s", async mode => {
    const raw = { reportedWorkDisposition: "done", summary: "Complete", evidence: [], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] } };
    const validated = validatePrpStructuredRunResult(raw);
    if (!validated.ok) throw new Error("Invalid fixture");
    const tools = new Map<string, any>(), emitted: any[] = [], notices: any[] = [];
    const projector = createCopilotToolEvidence({ sessionId: "session", turnId: "test-turn", workingDirectory: "/workspace",
      active: () => true, emit: event => { validateAcpxRichEvent(event); notices.push(event); } });
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult,
      ...(mode === "emit-failed" ? { emit: () => { throw new Error("fixture emission failed"); } } : {}) });
    const bridge = await startRunnerToolBridge({ handler, captureSemanticReceipt: () => projector.captureSemanticReceipt() });
    try {
      projector.tool({ type: "tool_call", tag: "tool_call", toolCallId: "native-call", kind: "other", status: "pending", rawInput: raw });
      const response = fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "paperclip_finish", arguments: raw } }) });
      if (mode === "forwarded") {
        await vi.waitFor(() => expect(tools.has("3")).toBe(true));
        expect(emitted).toEqual([{ callId: "3", operationId: "paperclip_finish", input: validated.result }]);
        // The receipt hashes the actual emitted input, not a second normalization.
        await loadActualToolCommands(tools).resolve({ callId: "3", turnId: "test-turn", result: { accepted: true }, error: null });
      }
      const body = await (await response).json() as ToolCallResponseBody;
      const receipt = readNativeSemanticReceipt({ contents: body.result.content });
      expect(receipt).toMatchObject({ schema: "paperclip.semantic_tool_receipt.v2", inputSha256: semanticInputSha256(raw),
        normalizedInputSha256: mode === "forwarded" ? semanticInputSha256(emitted[0].input) : null,
        outcome: mode === "forwarded" ? "returned" : "error" });
      expect(semanticInputSha256(raw)).not.toBe(semanticInputSha256(validated.result));
      projector.tool({ type: "tool_call", tag: "tool_call_update", toolCallId: "native-call", status: mode === "forwarded" ? "completed" : "failed",
        rawOutput: { contents: body.result.content } });
      const details = Object.fromEntries(notices.at(-1).payload.details.map((d: any) => [d.name, d.value]));
      expect(details).toMatchObject({ semanticInputSha256: semanticInputSha256(raw),
        semanticNormalizedInputSha256: mode === "forwarded" ? semanticInputSha256(emitted[0].input) : "null" });
      expect(notices.find(event => event.payload.category === "paperclip_semantic_tool_receipt_v2").payload.details).toHaveLength(8);
    } finally {
      for (const pending of tools.values()) pending.cleanup();
      await bridge.close();
    }
  });

  it("keeps a restored provider's restarted call ids distinct from earlier calls in the run", async () => {
    // A restored session starts a new provider process whose MCP request ids
    // restart. The controller keys calls by run and call id, so a reused id
    // would be mistaken for an earlier, already answered call.
    const raw = { reportedWorkDisposition: "done", summary: "Complete", evidence: [], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] } };
    const tools = new Map<string, any>(), emitted: any[] = [];
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult, callIdNamespace: "rgeneration1" });
    const commands = loadActualToolCommands(tools);
    const bridge = await startRunnerToolBridge({ handler, captureSemanticReceipt: () => () => {} });
    try {
      const response = fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "paperclip_finish", arguments: raw } }) });
      await vi.waitFor(() => expect(tools.has("rgeneration1:2")).toBe(true));
      expect(emitted).toEqual([expect.objectContaining({ callId: "rgeneration1:2", operationId: "paperclip_finish" })]);
      await commands.resolve({ callId: "rgeneration1:2", turnId: "test-turn", result: { accepted: true }, error: null });
      const body = await (await response).json() as ToolCallResponseBody;
      expect(body.result.isError).not.toBe(true);
    } finally {
      for (const pending of tools.values()) pending.cleanup();
      await bridge.close();
    }
  });

  it("names an admitted Claude call by its announced tool use through the actual sidecar bridge options", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("        semanticTools: {"), end = source.indexOf("        onGoalUpdate:", start);
    const create = new Function("params", "activeCopilotEvidence", "waitForTool", "CLAUDE_TOOL_USE_META_KEY", `return ({ ${source.slice(start, end)} }).semanticTools;`);
    const raw = { reportedWorkDisposition: "yielded", summary: "The review fix is published.", evidence: [], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: false, criteria: [], remainingWork: [{ description: "Wait for checks.", blocksCompletion: true }] } };
    const continuation = { kind: "monitor", summary: "Continue from saved task state.", idempotencyKey: "saved:task:receipt" };
    const admission = new ClaudeToolUseAdmission();
    admission.beginTurn("test-turn");
    const tools = new Map<string, any>(), emitted: any[] = [];
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult, callIdNamespace: "rgeneration1", toolUseAdmission: admission });
    const commands = loadActualToolCommands(tools);
    const bridge = await startRunnerToolBridge(create({ agent: "claude", tools: [] }, undefined, handler, CLAUDE_TOOL_USE_META_KEY));
    const finish = (id: number, toolUseId?: string) => fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "paperclip_finish", arguments: raw,
        ...(toolUseId ? { _meta: { [CLAUDE_TOOL_USE_META_KEY]: toolUseId, progressToken: id } } : {}) } }) })
      .then(response => response.json() as Promise<ToolCallResponseBody>);
    try {
      const missing = await finish(1);
      expect(missing.result).toMatchObject({ isError: true, content: [{ text: "Paperclip tool call has no provider tool-use identity" }] });
      expect(emitted).toEqual([]);
      admission.announce("test-turn", "toolu_01Finish");
      const response = finish(2, "toolu_01Finish");
      await vi.waitFor(() => expect(emitted.find(event => event.operationId === "get_task_context")).toBeDefined());
      expect(emitted[0].callId).toMatch(/^rgeneration1:continuation:/);
      await commands.resolve({ callId: emitted[0].callId, turnId: "test-turn", result: {
        run: { id: "test-run" }, activeTask: { executionRunId: "test-run" }, completionContinuation: continuation }, error: null });
      await vi.waitFor(() => expect(tools.has("tool-use:toolu_01Finish")).toBe(true));
      expect(emitted[1]).toMatchObject({ callId: "tool-use:toolu_01Finish", operationId: "paperclip_finish" });
      await commands.resolve({ callId: "tool-use:toolu_01Finish", turnId: "test-turn", result: { accepted: true }, error: null });
      expect((await response).result.isError).not.toBe(true);
    } finally {
      for (const pending of tools.values()) { pending.cleanup(); pending.reject(new Error("test cleanup")); }
      await bridge.close();
    }
  });

  it.each([["monitor", true], ["monitor", false], ["same_agent", true], ["same_agent", false]] as const)("resolves an omitted continuation before the production sidecar validator with saved %s authority=%s", async (kind, eligible) => {
    const raw = { reportedWorkDisposition: "yielded", summary: "The review fix is published.", evidence: [], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: false, criteria: [], remainingWork: [{ description: "Wait for checks.", blocksCompletion: true }] } };
    const continuation = { kind, summary: "Continue from saved task state.", idempotencyKey: "saved:task:receipt" };
    const tools = new Map<string, any>(), emitted: any[] = [];
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult });
    const commands = loadActualToolCommands(tools);
    const bridge = await startRunnerToolBridge({ handler, captureSemanticReceipt: () => () => {} });
    try {
      const response = fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "paperclip_finish", arguments: raw } }) });
      await vi.waitFor(() => expect(emitted.find(event => event.operationId === "get_task_context")).toBeDefined());
      const read = emitted[0];
      await commands.resolve({ callId: read.callId, turnId: "test-turn", result: {
        run: { id: "test-run" }, activeTask: { executionRunId: "test-run" }, completionContinuation: eligible ? continuation : null,
      }, error: null });
      if (eligible) {
        await vi.waitFor(() => expect(tools.has("3")).toBe(true));
        expect(emitted.map(event => event.operationId)).toEqual(["get_task_context", "paperclip_finish"]);
        expect(emitted[1].input).toMatchObject({ reportedWorkDisposition: "yielded", continuation });
        expect(validatePrpStructuredRunResult(emitted[1].input).ok).toBe(true);
        await commands.resolve({ callId: "3", turnId: "test-turn", result: { accepted: true }, error: null });
      }
      const body = await (await response).json() as ToolCallResponseBody;
      const receipt = readNativeSemanticReceipt({ contents: body.result.content });
      expect(receipt).toMatchObject({ inputSha256: semanticInputSha256(raw),
        normalizedInputSha256: eligible ? semanticInputSha256(emitted[1].input) : null, outcome: eligible ? "returned" : "error" });
      if (!eligible) {
        expect(emitted).toHaveLength(1);
        expect(body.result.isError).toBe(true);
        expect(body.result.content[0].text).toContain("no eligible saved monitor");
      }
    } finally {
      for (const pending of tools.values()) { pending.cleanup(); pending.reject(new Error("test cleanup")); }
      await bridge.close();
    }
  });

  it("keeps sidecar completion identity reserved and refuses cancellation during its monitor read", async () => {
    const tools = new Map<string, any>(), emitted: any[] = [], capture = vi.fn(() => vi.fn());
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult });
    const controller = new AbortController();
    const call = { tool: "paperclip_finish", callId: "finish", arguments: { reportedWorkDisposition: "yielded", summary: "Wait for checks.", evidence: [], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: false, criteria: [], remainingWork: [] } },
      signal: controller.signal, captureNormalizedInput: capture };
    const result = handler(call).catch(error => error);
    try {
      await vi.waitFor(() => expect(emitted).toHaveLength(1));
      await expect(handler(call)).rejects.toThrow("duplicated");
    } finally { controller.abort(); }
    expect((await result as Error).message).toContain("cancelled");
    expect(capture).not.toHaveBeenCalled();
    expect(tools.size).toBe(0);
    expect(emitted[0].operationId).toBe("get_task_context");
  });

  it("does not capture normalized authority when actual sidecar validation fails", async () => {
    const emitted: unknown[] = [], capture = vi.fn(() => vi.fn());
    const wait = loadWaitForTool({ tools: new Map(), emitted, validate: validatePrpStructuredRunResult });
    await expect(wait({ tool: "paperclip_finish", callId: "bad", arguments: {}, signal: new AbortController().signal,
      captureNormalizedInput: capture })).rejects.toThrow("ACPX semantic result failed PRP schema validation");
    expect(capture).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it("rejects normalized/envelope expansion at the actual frame writer before committing a receipt", async () => {
    const raw = { reportedWorkDisposition: "done", summary: "Complete", evidence: [{ ref: "" }], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] } };
    const request = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "paperclip_finish", arguments: raw } };
    raw.evidence[0]!.ref = "x".repeat(ACPX_SIDECAR_MAX_FRAME_BYTES - 1 - Buffer.byteLength(JSON.stringify(request)));
    expect(Buffer.byteLength(JSON.stringify(request))).toBe(ACPX_SIDECAR_MAX_FRAME_BYTES - 1);
    const validation = validatePrpStructuredRunResult(raw);
    if (!validation.ok) throw new Error("Invalid fixture");
    expect(Buffer.byteLength(JSON.stringify(validation.result))).toBeLessThanOrEqual(ACPX_SIDECAR_MAX_FRAME_BYTES);
    const wire = loadActualSidecarWriter();
    const tools = new Map<string, unknown>(), emitted: unknown[] = [];
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult, emit: wire.emit });
    const bridge = await startRunnerToolBridge({ handler, captureSemanticReceipt: () => () => {} });
    try {
      const body = await (await fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify(request) })).json() as ToolCallResponseBody;
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toBe("ACPX semantic tool call exceeds the sidecar frame limit");
      expect(readNativeSemanticReceipt({ contents: body.result.content })).toMatchObject({ outcome: "error", normalizedInputSha256: null });
      expect(tools.size).toBe(0);
      expect(emitted).toEqual([]);
      expect(wire.writes).toEqual([]);
      expect(wire.errors).toEqual(["[paperclip-acpx-sidecar] output_frame_too_large\n"]);
      expect(wire.sequence()).toBe(0);
      expect(wire.emit("runtime.diagnostic", { code: "bounded", message: "rejected" })).toBe(true);
      expect(JSON.parse(wire.writes[0]!)).toMatchObject({ sequence: 1, eventType: "runtime.diagnostic" });
    } finally { await bridge.close(); }
  });

  it.each(["backpressure", "throws"] as const)("uses actual writer acceptance, preserving %s semantics", async mode => {
    const wire = loadActualSidecarWriter(mode);
    const tools = new Map<string, any>(), emitted: any[] = [], commit = vi.fn(), capture = vi.fn((_input: unknown) => commit);
    const raw = { reportedWorkDisposition: "done", summary: "Complete", evidence: [], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] } };
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult, emit: wire.emit });
    const pending = handler({ tool: "paperclip_finish", callId: "3", arguments: raw, signal: new AbortController().signal, captureNormalizedInput: capture });
    if (mode === "throws") {
      await expect(pending).rejects.toThrow("fixture write failed");
      expect(commit).not.toHaveBeenCalled(); expect(tools.size).toBe(0); expect(wire.sequence()).toBe(0);
    } else {
      await vi.waitFor(() => expect(tools.has("3")).toBe(true));
      expect(commit).not.toHaveBeenCalled(); expect(tools.has("3")).toBe(true); expect(wire.sequence()).toBe(1);
      expect(JSON.parse(wire.writes[0]!).payload.input).toEqual(capture.mock.calls[0]![0]);
      await loadActualToolCommands(tools).resolve({ callId: "3", turnId: "test-turn", result: { accepted: true }, error: null });
      await expect(pending).resolves.toEqual({ accepted: true });
      expect(commit).toHaveBeenCalledOnce();
    }
  });

  it("bounds aggregate blocked output and requests shutdown without consuming rejected event identities", () => {
    const wire = loadActualSidecarWriter("backpressure");
    expect(wire.emit("runtime.diagnostic", { message: "accepted" })).toBe(true);
    wire.bufferedBytes(4 * ACPX_SIDECAR_MAX_FRAME_BYTES - 1);
    expect(wire.emit("runtime.diagnostic", { message: "cannot fit" })).toBe(false);
    expect(wire.sequence()).toBe(1);
    expect(wire.shutdownReasons).toEqual(["ACPX sidecar output buffer limit exceeded"]);
    expect(wire.errors).toEqual(["[paperclip-acpx-sidecar] output_buffer_limit_exceeded\n"]);
    wire.bufferedBytes(0);
    expect(wire.emit("runtime.turn_terminal", { status: "completed" })).toBe(false);
    expect(wire.writes).toHaveLength(1);
    expect(wire.shutdownReasons).toHaveLength(1);
  });

  it("stops its owned provider under real stdout backpressure and exits with failure after draining", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-sidecar-output-pressure-"));
    const loader = join(root, "provider-loader.mjs");
    const fakeHost = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(loader, `import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js")) {
          return { url: ${JSON.stringify(fakeHost)}, shortCircuit: true };
        }
        return next(specifier, context);
      } });`);
    const child = spawn(process.execPath, ["--import", "tsx", "--import", loader,
      fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url))],
    { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, PAPERCLIP_TEST_OUTPUT_ROOT: root } });
    const exited = once(child, "exit");
    let stderr = "", stdout = "";
    child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
    child.stdout.setEncoding("utf8").on("data", text => { stdout += text; });
    const send = (id: number, command: string, params: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id, command, params })}\n`);
    };
    const response = async (id: number) => {
      await vi.waitFor(() => {
        expect(child.exitCode, stderr).toBeNull();
        expect(stdout.split("\n").some(line => line && JSON.parse(line).id === id), stderr).toBe(true);
      }, { timeout: 5000 });
      const frame = stdout.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(frame => frame.id === id);
      expect(frame.ok, JSON.stringify(frame)).toBe(true);
    };
    let providerPid: number | undefined;
    try {
      send(1, "initialize", { agent: "codex", model: "gpt-5.6-sol" }); await response(1);
      send(2, "session.open", { agent: "codex", model: "gpt-5.6-sol", runtimeDirectory: root,
        workingDirectory: root, normalizedSessionId: "blocked-output-session", permissionMode: "deny-all",
        systemInstructions: "Generate synthetic local output.", tools: [] }); await response(2);
      providerPid = Number(readFileSync(join(root, "provider-pid"), "utf8"));
      send(3, "run.attach", { runId: "blocked-output-run", catalogRevision: 1, tools: [] }); await response(3);
      child.stdout.pause();
      send(4, "turn.start", { turnId: "blocked-output-turn", message: "Fill the blocked pipe." });
      await vi.waitFor(() => expect(existsSync(join(root, "provider-cleanup.json")), stderr).toBe(true), { timeout: 8000 });
      const cleanup = JSON.parse(readFileSync(join(root, "provider-cleanup.json"), "utf8"));
      expect(cleanup).toMatchObject({ reason: "ACPX sidecar output buffer limit exceeded", pid: providerPid,
        closeCount: 1, code: 0, signal: null });
      expect(cleanup.bufferedBytes).toBeGreaterThan(3 * ACPX_SIDECAR_MAX_FRAME_BYTES);
      expect(cleanup.bufferedBytes).toBeLessThanOrEqual(4 * ACPX_SIDECAR_MAX_FRAME_BYTES);
      expect(() => process.kill(providerPid!, 0)).toThrow();
      expect(child.exitCode).toBeNull();
      expect(stderr).toContain("output_buffer_limit_exceeded");
      child.stdout.resume();
      expect(await exited).toEqual([1, null]);
      const events = stdout.trim().split("\n").map(line => JSON.parse(line)).filter(frame => frame.sequence);
      expect(events.length).toBeGreaterThan(256);
      expect(events.map(frame => frame.sequence)).toEqual(events.map((_frame, index) => index + 1));
      expect(events.some(frame => frame.eventType === "runtime.turn_terminal" && frame.payload.status === "completed")).toBe(false);
    } finally {
      child.stdout.resume();
      child.stdin.end();
      if (providerPid && !existsSync(join(root, "provider-cleanup.json"))) { try { process.kill(providerPid, "SIGKILL"); } catch {} }
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("reaps the output-pressure fixture provider when its owner dies before cleanup", async () => {
    const fixture = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    const owner = spawn(process.execPath, ["--input-type=module", "-e", `
      import { AcpxRuntimeHost } from ${JSON.stringify(fixture)};
      const host = new AcpxRuntimeHost({});
      host.provider.once("message", () => process.send(host.provider.pid));
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: { PATH: process.env.PATH } });
    const exited = once(owner, "exit");
    let providerPid: number | undefined;
    try {
      [providerPid] = await once(owner, "message");
      expect(typeof providerPid).toBe("number");
      owner.kill("SIGKILL");
      await exited;
      await vi.waitFor(() => expect(() => process.kill(providerPid!, 0)).toThrow());
    } finally {
      if (providerPid) { try { process.kill(providerPid, "SIGKILL"); } catch {} }
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await exited.catch(() => undefined);
    }
  });


  it.each(["success", "accepted-false", "error", "cancel", "timeout", "receiver-rejected"])(
    "commits normalized delivery only after the actual tool.resolve handler succeeds: %s",
    async mode => {
      const credentialCanary = "custom-observability-credential-canary";
      if (mode === "error") vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_HEADERS", `x-custom=${credentialCanary}`);
      const raw = { reportedWorkDisposition: "done", summary: "Complete", evidence: [{ ref: mode === "receiver-rejected" ? "x".repeat(300 * 1024) : "fixture" }], verification: [],
        completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] } };
      const validation = validatePrpStructuredRunResult(raw);
      if (!validation.ok) throw new Error("Invalid fixture");
      const wire = loadActualSidecarWriter(), tools = new Map<string, unknown>(), emitted: unknown[] = [], receipts: unknown[] = [];
      const commands = loadActualToolCommands(tools);
      const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult, emit: wire.emit });
      const bridge = await startRunnerToolBridge({ handler, timeoutMs: 500, captureSemanticReceipt: () => receipt => receipts.push(receipt) });
      const headers = { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" };
      const params = { callId: "3", turnId: "test-turn", result: { accepted: mode !== "accepted-false" }, error: null };
      try {
        const response = fetch(bridge.url, { method: "POST", headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "paperclip_finish", arguments: raw } }) });
        await vi.waitFor(() => expect(tools.has("3")).toBe(true), { interval: 5, timeout: 400 });
        expect(wire.writes).toHaveLength(1);
        expect(JSON.parse(wire.writes[0]!).payload.input).toEqual(validation.result);
        expect(receipts).toEqual([]);
        // These all enter the actual parsed command handler. None may consume
        // the pending call or attest delivery for a different request/turn.
        await expect(commands.resolve({ ...params, callId: "missing" })).rejects.toThrow("stale or unknown");
        await expect(commands.resolve({ ...params, turnId: "foreign" })).rejects.toThrow("stale or unknown");
        commands.setTurn("foreign");
        await expect(commands.resolve(params)).rejects.toThrow("stale or unknown");
        commands.setTurn("test-turn");
        expect(tools.has("3")).toBe(true);
        if (mode === "success" || mode === "accepted-false") {
          await expect(commands.resolve(params)).resolves.toEqual({ resolved: true });
        } else if (mode === "error") {
          await expect(commands.resolve({ ...params, result: undefined, error: { message: `Receiver rejected completion: ${credentialCanary}` } })).resolves.toEqual({ resolved: true });
        } else if (mode === "cancel") {
          const cancelled = await fetch(bridge.url, { method: "POST", headers,
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }) });
          expect(cancelled.status).toBe(202);
        } else if (mode === "receiver-rejected") {
          // Actual writer acceptance is not receiver admission. This frame is
          // over Rust's payload bound; no correlated resolution arrives.
          expect(Buffer.byteLength(JSON.stringify(JSON.parse(wire.writes[0]!).payload))).toBeGreaterThan(256 * 1024);
          expect(Buffer.byteLength(wire.writes[0]!)).toBeLessThan(ACPX_SIDECAR_MAX_FRAME_BYTES);
        }
        const body = await (await response).json() as ToolCallResponseBody;
        if (mode === "error") {
          expect(JSON.stringify(body)).not.toContain(credentialCanary);
          expect(JSON.stringify(body)).toContain("[REDACTED]");
        }
        const delivered = mode === "success" || mode === "accepted-false";
        const receipt = readNativeSemanticReceipt({ contents: body.result.content });
        expect(receipt).toMatchObject({ normalizedInputSha256: delivered ? semanticInputSha256(validation.result) : null,
          inputSha256: semanticInputSha256(raw), outcome: delivered ? "returned" : "error" });
        expect(receipts).toEqual([receipt]);
        expect(tools.size).toBe(0);
        await expect(commands.resolve(params)).rejects.toThrow("stale or unknown");
        expect(receipts).toEqual([receipt]);
      } finally { await bridge.close(); }
    },
  );

  it.each(["value", "property", "collision"])("rejects semantic %s Unicode rewriting before capture or write", async kind => {
    const raw = { reportedWorkDisposition: "done", summary: kind === "value" ? "\ud800" : "Complete", evidence: [{ ref: "fixture" } as Record<string, string>], verification: [],
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] } };
    if (kind !== "value") raw.evidence[0]!["\udc00"] = "one";
    if (kind === "collision") raw.evidence[0]!["\ufffd"] = "two";
    expect(validatePrpStructuredRunResult(raw).ok).toBe(true);
    const wire = loadActualSidecarWriter(), tools = new Map<string, unknown>(), emitted: unknown[] = [], capture = vi.fn(() => vi.fn());
    const handler = loadWaitForTool({ tools, emitted, validate: validatePrpStructuredRunResult, emit: wire.emit });
    await expect(handler({ tool: "paperclip_finish", callId: "3", arguments: raw, signal: new AbortController().signal,
      captureNormalizedInput: capture })).rejects.toThrow("cannot be encoded without changing its identity");
    expect(capture).not.toHaveBeenCalled(); expect(tools.size).toBe(0); expect(emitted).toEqual([]);
    expect(wire.writes).toEqual([]); expect(wire.sequence()).toBe(0);
  });

  it("preserves validated native assistant boundaries without exposing Kimi provenance metadata", () => {
    const source = readFileSync(fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url)), "utf8");
    const start = source.indexOf('  if (event.type === "text_delta") {', source.indexOf("function sanitizeRuntimeEvent"));
    const end = source.indexOf('  if (event.type === "status") {', start);
    const sanitize = new Function("boundedOptionalText", "stableProviderIdentity", `return event => {${source.slice(start, end)} return null;}`)(
      (value: string) => value, (value: string) => `stable-${value}`,
    );
    const projection = createKimiMessageProjection<{ type: string; text: string; stream: string; messageId: string; meta: Record<string, string> }>();
    const event = (kind: string, text = "", stream = "output") => ({ type: "text_delta", text, stream,
      messageId: `kimi-message-${"a".repeat(64)}`,
      meta: { origin: "kimi-native-assistant", source: "kimi-turn-step-v1", kind, secret: "PRIVATE_PROVENANCE" } });
    const frames = [sanitize(projection.normalize(event("start"))),
      sanitize(projection.normalize(event("delta", "Working."))),
      sanitize(projection.normalize(event("delta", "Private reasoning", "thought"))),
      sanitize(projection.normalize(event("end:tool_use")))];
    expect(frames[0]).toMatchObject({ text: "", assistantMessageBoundary: { phase: "start" } });
    expect(frames[1]).toMatchObject({ type: "text_delta", text: "Working." });
    expect(frames[2]).toMatchObject({ type: "thinking" });
    expect(frames[3]).toMatchObject({ text: "", assistantMessageBoundary: { phase: "end", stopReason: "toolUse" } });
    expect(new Set(frames.map(frame => frame.messageId)).size).toBe(1);
    expect(JSON.stringify(frames)).not.toContain("PRIVATE_PROVENANCE");
    expect(JSON.stringify(frames)).not.toContain("kimi-native-assistant");
    projection.settle();
  });

  it("turns Claude status banners into paired provider notices before text projection", () => {
    const source = readFileSync(fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url)), "utf8");
    const sanitizer = source.slice(source.indexOf("function sanitizeRuntimeEvent"), source.indexOf("function claudeStatusBannerNotice"));
    // The banner check runs before the text_delta projection.
    expect(sanitizer.indexOf("claudeStatusBannerNotice(event)")).toBeGreaterThan(0);
    expect(sanitizer.indexOf("claudeStatusBannerNotice(event)")).toBeLessThan(sanitizer.indexOf('if (event.type === "text_delta")'));
    const start = source.indexOf("function claudeStatusBannerNotice");
    const end = source.indexOf("\nfunction sanitizeRuntimeStatus", start);
    expect(start).toBeGreaterThan(0);
    const fn = stripTypeScriptTypes(source.slice(start, end));
    const make = (agent: string) => new Function("classifyClaudeStatusBanner", "createClaudeCompactionTracker",
      `let initializedAgent = ${JSON.stringify(agent)}; const claudeCompactionTracker = createClaudeCompactionTracker(); ${fn} return claudeStatusBannerNotice;`,
    )(classifyClaudeStatusBanner, createClaudeCompactionTracker) as (event: Record<string, unknown>) => Record<string, unknown> | null;
    const notice = make("claude");
    const chunk = (text: string, messageId?: string) => ({ type: "text_delta", stream: "output", text, ...(messageId ? { messageId } : {}) });
    const started = notice(chunk("Compacting..."));
    expect(notice({ ...chunk("Interleaved thought"), stream: "thought" })).toBeNull();
    const keepalive = notice(chunk("Compacting..."));
    const completed = notice(chunk("\n\nCompacting completed."));
    const next = notice(chunk("Compacting..."));
    expect(started).toMatchObject({ type: "provider_notice", category: "context_compaction", noticeKey: "compaction-1",
      details: [{ name: "Phase", value: "running" }] });
    expect(keepalive).toMatchObject({ noticeKey: "compaction-1", details: [{ name: "Phase", value: "running" }] });
    expect(completed).toMatchObject({ noticeKey: "compaction-1", details: [{ name: "Phase", value: "completed" }] });
    expect(next).toMatchObject({ noticeKey: "compaction-2" });
    expect(notice(chunk("**Warning:** Stop hook blocked continuation"))).toMatchObject({
      type: "provider_notice", category: "provider_informational", severity: "warning", summary: "Stop hook blocked continuation",
    });
    expect(notice(chunk("Compacting...", "msg_01"))).toBeNull();
    expect(notice({ ...chunk("Compacting..."), stream: "thought" })).toBeNull();
    expect(make("codex")(chunk("Compacting..."))).toBeNull();
  });
  it("passes only validated Pi native boundaries and history through the real text sanitizer", () => {
    const source = readFileSync(fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url)), "utf8");
    const start = source.indexOf('  if (event.type === "text_delta") {', source.indexOf("function sanitizeRuntimeEvent"));
    const end = source.indexOf('  if (event.type === "status") {', start);
    expect(start).toBeGreaterThan(0);
    const sanitize = new Function("boundedOptionalText", "stableProviderIdentity", `return event => {${source.slice(start, end)} return null;}`)(
      (value: string) => value, (value: string) => `stable-${value}`,
    );
    type PiTextFrame = { type: string; text: string; stream: string; messageId: string; meta: Record<string, string> };
    const projection = createPiMessageProjection<PiTextFrame>();
    const event = (kind: string): PiTextFrame => ({ type: "text_delta", text: "", stream: "output", messageId: `pi-message-${"a".repeat(64)}`,
      meta: { origin: "pi-native-assistant", source: "pi-rpc-message-v1", kind, secret: "DROP_ME" } });
    const startFrame = sanitize(projection.normalize(event("start")));
    const endFrame = sanitize(projection.normalize(event("end:toolUse")));
    expect(startFrame).toMatchObject({ text: "", piMessageBoundary: { phase: "start" } });
    expect(endFrame).toMatchObject({ text: "", piMessageBoundary: { phase: "end", stopReason: "toolUse" } });
    expect(startFrame.messageId).toBe(endFrame.messageId);
    expect(JSON.stringify([startFrame, endFrame])).not.toContain("DROP_ME");
    projection.settle();
    const loaded = createPiMessageProjection<PiTextFrame>();
    const history = sanitize(loaded.normalize({ ...event("history"), messageId: `pi-history-message-${"b".repeat(64)}`,
      text: "old reply", meta: { origin: "pi-history-assistant", source: "pi-session-history-v1", kind: "history" } }));
    expect(history).toMatchObject({ text: "old reply", piMessageHistory: true }); loaded.settle();
  });
  it.each(["pi", "copilot", "cursor", "codex", "claude"])("offers verified session permission grants only for %s", async agent => {
    const source = readFileSync(fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url)), "utf8");
    const start = source.indexOf("  const { signal } = context;", source.indexOf("async function waitForPermission"));
    const end = source.indexOf("\nasync function waitForInput", start);
    expect(start).toBeGreaterThan(0);
    const permissions = new Map<string, unknown>();
    const emitted: Array<{ choices: Array<{ key: string }>; origin: unknown }> = [];
    const wait = new Function("permissions", "openParams", "normalizeAcpxPermission", "emit",
      `let turnId = "turn-1", requestSequence = 0; const MAX_PENDING_INPUTS = 512;
       const stableRequestId = () => "request-1"; const requireAcpxResponseDelivery = c => c.responseDelivery;
       return async function(activeTurnId, agent, request, context, toolEvidence) { ${source.slice(start, end)}`)(
      permissions, { agent }, normalizeAcpxPermission, (_event: string, payload: { choices: Array<{ key: string }>; origin: unknown }) => emitted.push(payload),
    );
    const abort = new AbortController();
    const pending = wait("turn-1", agent, { sessionId: "session", inferredKind: "edit", raw: {
      sessionId: "session", toolCall: { toolCallId: "call", title: "Edit file" },
      options: ["allow_once", "allow_always", "reject_once"].map(kind => ({ kind, optionId: kind, name: kind })),
    } }, { signal: abort.signal, responseDelivery: Promise.resolve() });
    expect(emitted[0]!.origin).toEqual({ adapter: "acpx-runtime-sidecar", provider: agent, method: "session/request_permission" });
    expect(emitted[0]!.choices.some(choice => choice.key === "accept_for_session")).toBe(agent === "pi" || agent === "copilot");
    abort.abort();
    await expect(pending).resolves.toEqual({ outcome: "cancel" });
    expect(permissions.size).toBe(0);
  });
  it.each(["safe", "missing", "conflicting", "outside"])("puts Copilot target context in the first permission frame (%s)", async scenario => {
    const safe = scenario === "safe";
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("  const { signal } = context;", source.indexOf("async function waitForPermission"));
    const end = source.indexOf("\nasync function waitForInput", start);
    const permissions = new Map<string, { normalized: ReturnType<typeof normalizeAcpxPermission> }>();
    const emitted: Array<{ title: string; choices: Array<{ key: string }> }> = [];
    const wait = new Function("permissions", "openParams", "normalizeAcpxPermission", "emit",
      `let turnId = "turn-1", requestSequence = 0; const MAX_PENDING_INPUTS = 512;
       const stableRequestId = () => "request-1"; const requireAcpxResponseDelivery = c => c.responseDelivery;
       return async function(activeTurnId, agent, request, context, toolEvidence) { ${source.slice(start, end)}`)(
      permissions, { agent: "copilot", workingDirectory: "/workspace" }, normalizeAcpxPermission,
      (_event: string, payload: typeof emitted[number]) => emitted.push(payload),
    );
    const abort = new AbortController();
    const pending = wait("turn-1", "copilot", { inferredKind: "edit", raw: {
      sessionId: "native-session", toolCall: { toolCallId: "call", title: "Create file", kind: "edit",
        rawInput: { ...(scenario === "missing" ? {} : { path: scenario === "outside" ? "../outside.txt" : "/workspace/new.txt" }),
          ...(scenario === "conflicting" ? { fileName: "other.txt" } : {}), content: "PRIVATE_CONTENT" } },
      options: ["allow_once", "allow_always", "reject_once"].map(kind => ({ kind, optionId: kind, name: kind })),
    } }, { signal: abort.signal, responseDelivery: Promise.resolve() });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.title).toBe(safe ? "Change file: new.txt" : "File change requested; target unavailable. Deny or cancel this request.");
    expect(emitted[0]!.choices.map(x => x.key)).toEqual(safe
      ? ["accept", "accept_for_session", "decline", "cancel"] : ["decline", "cancel"]);
    expect(JSON.stringify(emitted)).not.toContain("PRIVATE_CONTENT");
    if (!safe) for (const action of ["accept", "accept_for_session"] as const) {
      expect(() => permissions.get("request-1")!.normalized.resolve({ action })).toThrow("offered choice");
    }
    abort.abort(); await expect(pending).resolves.toEqual({ outcome: "cancel" });
    expect(permissions.size).toBe(0);
  });
  it("returns the sidecar retirement flag only after cancellation settlement and rejects stale turns", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf('    const expected = boundedIdentity', source.indexOf('if (request.command === "turn.cancel")'));
    const end = source.indexOf('\n  if (request.command === "permission.resolve")', start);
    let settle!: () => void;
    const cleanup = new Promise<void>(resolve => { settle = resolve; });
    let closed = false;
    const host = { interruptActiveTurn: vi.fn(async () => { await cleanup; closed = true; }), isClosed: () => closed };
    const cancel = new Function("requireHost", `
      const turnId = "active-turn";
      const boundedIdentity = x => x, boundedOptionalText = (x, fallback) => x ?? fallback;
      return async function(request) { ${source.slice(start, end)}
    `)(() => host);
    await expect(cancel({ params: { turnId: "stale" } })).rejects.toThrow("stale");
    expect(host.interruptActiveTurn).not.toHaveBeenCalled();
    const pending = cancel({ params: { turnId: "active-turn", reason: "Stop" } });
    let acknowledged = false; void pending.then(() => { acknowledged = true; });
    await Promise.resolve(); expect(acknowledged).toBe(false);
    settle(); await expect(pending).resolves.toEqual({ cancelled: true, sessionClosed: true });
    host.interruptActiveTurn.mockRejectedValueOnce(new Error("provider cleanup incomplete"));
    await expect(cancel({ params: { turnId: "active-turn" } })).rejects.toThrow("cleanup incomplete");
  });

  it("emits permission delivery evidence only after the actual response write settles", async () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf('    const requestId = boundedIdentity', source.indexOf('if (request.command === "permission.resolve")'));
    const end = source.indexOf('\n  if (request.command === "input.resolve")', start);
    const execute = new Function("permissions", "deliverAcpxResponse", "parseHarnessRuntimeRequestResolution", `
      const turnId = "turn"; const boundedIdentity = x => x;
      return async function(request) { ${source.slice(start, end)}
    `);
    for (const reject of [false, true]) {
      let resolve!: () => void, fail!: (error: Error) => void;
      const delivery = new Promise<void>((r, j) => { resolve = r; fail = j; });
      const deliveredEvidence = vi.fn(), settle = vi.fn();
      const permissions = new Map([["request", { turnId: "turn", normalized: { resolve: () => ({ outcome: "reject_once" }) }, cleanup() {}, settle, responseDelivery: delivery, deliveredEvidence }]]);
      const run = execute(permissions, deliverAcpxResponse, () => ({ action: "decline" }))({ params: { requestId: "request", turnId: "turn" } });
      expect(settle).toHaveBeenCalledWith({ outcome: "reject_once" });
      expect(deliveredEvidence).not.toHaveBeenCalled();
      if (reject) { fail(new Error("write failed")); await expect(run).rejects.toThrow("write failed"); expect(deliveredEvidence).not.toHaveBeenCalled(); }
      else { resolve(); await expect(run).resolves.toEqual({ resolved: true }); expect(deliveredEvidence).toHaveBeenCalledExactlyOnceWith("reject_once"); }
    }
  });
  it("preserves ACP input presence through the bounded sidecar handoff", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url)),
      "utf8",
    );
    const start = source.indexOf("function boundRuntimeEventForNormalization");
    const end = source.indexOf("\nfunction sanitizeRuntimeEvent", start);
    if (start < 0 || end < 0) throw new Error("sidecar normalization source not found");
    const functionSource = source
      .slice(start, end)
      .replace(
        /function boundRuntimeEventForNormalization\(\n  event: AcpRuntimeEvent,\n\): AcpRuntimeEvent \{/,
        "function boundRuntimeEventForNormalization(event) {",
      )
      .replace("  } as BoundedRuntimeToolEvent;", "  };");
    const bound = new Function(
      "boundedOptionalText", "stableProviderIdentity", "safeAcpxLocations", "openParams", "safeOutput",
      "toolFileChangesFromAcpContent", "sidecarWorkspaceRoots",
      `return (${functionSource});`,
    )(
      (value: unknown, fallback: string, max: number) => typeof value === "string" ? value.slice(0, max) : fallback,
      (value: string) => value,
      () => [],
      null,
      () => ({ output: null, outputBytes: 0, outputTruncated: false, outputDigest: null }),
      toolFileChangesFromAcpContent,
      () => ["/work/repo"],
    ) as (event: Record<string, unknown>) => Record<string, unknown>;
    const bounded = bound({
      type: "tool_call", toolCallId: "provider-tool", title: "search", kind: "other",
      status: "pending", rawInput: { secret: "must not cross" }, rawOutput: null,
    });
    expect(bounded.inputUpdated).toBe(true);
    expect(bounded).not.toHaveProperty("rawInput");
    const canonical = canonicalProviderEventsFromAcpxRuntimeEvent(bounded as never, "fallback")[0]!;
    expect(canonical.payload).toMatchObject({ inputUpdated: true });
    expect(JSON.stringify(canonical.payload)).not.toContain("must not cross");
    expect(source).toContain("? boundedTool.inputUpdated");

    // ACP diff content crosses as bounded, workspace-relative fileChanges.
    const edit = bound({
      type: "tool_call", toolCallId: "edit-tool", title: "Edit", kind: "edit", status: "completed",
      content: [{ type: "diff", path: "/work/repo/a.js", oldText: "a", newText: "b" }],
    });
    expect(edit.paperclipFileChanges).toEqual([
      expect.objectContaining({ path: "a.js", operation: "modify", additions: 1, deletions: 1 }),
    ]);
    expect(edit).not.toHaveProperty("content");
  });

  it.each(["paperclip_finish", "paperclip_block"])(
    "bounds pending %s calls before reserved handling and resumes admission",
    async (operationId) => {
      const tools = new Map<string, unknown>();
      for (let index = 0; index < 512; index++) tools.set(`pending-${index}`, {});
      const emitted: unknown[] = [];
      const waitForTool = loadWaitForTool({ tools, emitted });
      const signal = new AbortController();
      await expect(waitForTool({
        callId: `${operationId}-at-capacity`, tool: operationId,
        arguments: operationId === "paperclip_block" ? { reportedWorkDisposition: "blocked" } : { reportedWorkDisposition: "done" },
        signal: signal.signal,
      })).rejects.toThrow("ACPX pending tool limit reached");
      expect(emitted).toEqual([]);
      expect(tools.size).toBe(512);

      tools.delete("pending-0");
      const admitted = waitForTool({
        callId: `${operationId}-after-release`, tool: operationId,
        arguments: operationId === "paperclip_block" ? { reportedWorkDisposition: "blocked" } : { reportedWorkDisposition: "done" },
        signal: signal.signal,
      });
      await Promise.resolve();
      expect(tools.has(`${operationId}-after-release`)).toBe(true);
      signal.abort();
      await expect(admitted).rejects.toThrow("ACPX tool call was cancelled");
      expect(tools.size).toBe(511);
    },
  );

  it("shuts down without using readline after stdin closes", async () => {
    const sidecar = startSidecar();
    sidecar.write(initializeRequest(1, "codex"));
    await expect(
      sidecar.next((frame) => frame.id === 1),
    ).resolves.toMatchObject({
      id: 1,
      ok: true,
    });

    await sidecar.close();

    expect(sidecar.stderr()).not.toContain("ERR_USE_AFTER_CLOSE");
  });

  it.each(["stdin", "SIGTERM", "SIGINT"] as const)("records pending calls before %s shutdown rejects them", async trigger => {
    const root = mkdtempSync(join(tmpdir(), "acpx-shutdown-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          for (const callId of ["resolved", "cancelled", "pending-1", "pending-2"]) {
            const controller = new AbortController();
            this.options.semanticTools.handler({callId, tool:"call_api", arguments:{secret:"PRIVATE_REQUEST_BODY"}, signal:controller.signal})
              .then(() => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":resolved\\n"),
                error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":"+error.message+"\\n"));
            if (callId === "cancelled") controller.abort();
          }
          return {requestId, promptStarted:Promise.resolve(), result:this.result, events:(async function*(){})()};
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = async (id:number, command:string, params:Record<string,unknown>) => {
      sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
      expect(await sidecar.next(frame=>frame.id === id)).toMatchObject({ok:true});
    };
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      await send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"shutdown-session",permissionMode:"deny-all",systemInstructions:"Test shutdown.",tools:[]});
      await send(3,"run.attach",{runId:"shutdown-run",catalogRevision:1,tools:[]});
      await send(4,"turn.start",{turnId:"shutdown-turn",message:"Test pending calls."});
      await sidecar.next(frame=>frame.eventType === "runtime.tool_called" && (frame.payload as Record<string,unknown>).callId === "pending-2");
      await send(5,"tool.resolve",{turnId:"shutdown-turn",callId:"resolved",result:{private:"PRIVATE_RESPONSE_BODY"}});
      await expect(sidecar.shutdown(trigger)).resolves.toEqual({code:0, signal:null});
      expect(sidecar.stderr()).toContain("sidecar_shutdown_requested");
      const observation = await sidecar.next(frame=>frame.eventType === "runtime.diagnostic" && (frame.payload as Record<string,unknown>).code === "sidecar_shutdown_requested");
      expect(observation).toMatchObject({runId:"shutdown-run",turnId:"shutdown-turn"});
      const snapshot = JSON.parse((observation.payload as {message:string}).message);
      expect(snapshot).toMatchObject({reason:trigger === "stdin" ? "sidecar stdin closed" : `sidecar received ${trigger}`,
        pendingTools:2,pendingInputs:0,pendingPermissions:0,normalizingTools:0,truncatedTools:0});
      expect(snapshot.tools.map((tool:{callIdSha256:string})=>tool.callIdSha256)).toEqual(
        ["pending-1","pending-2"].map(id=>createHash("sha256").update(id).digest("hex")));
      expect(snapshot.tools.every((tool:{elapsedMs:number})=>Number.isFinite(tool.elapsedMs) && tool.elapsedMs >= 0)).toBe(true);
      expect(sidecar.stderr()).not.toContain("PRIVATE_");
      expect(sidecar.pending(frame=>frame.eventType === "runtime.diagnostic" && (frame.payload as Record<string,unknown>).code === "sidecar_shutdown_requested")).toBe(0);
      const outcomes = readFileSync(join(root,"outcomes"),"utf8");
      expect(outcomes).toContain("resolved:resolved");
      expect(outcomes).toContain("cancelled:ACPX tool call was cancelled");
      expect(outcomes).toContain(`pending-1:${snapshot.reason}`);
      expect(outcomes).toContain(`pending-2:${snapshot.reason}`);
      expect(JSON.parse(readFileSync(join(root,"provider-cleanup.json"),"utf8"))).toMatchObject({closeCount:1,code:0});
    } finally { await sidecar.close(); rmSync(root,{recursive:true,force:true}); }
  }, 15000);

  it("absorbs a late tool.resolve once for a provider-aborted ordinary tool without failing the active turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-aborted-tool-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          let finishTurn;
          const result = new Promise((resolve) => { finishTurn = resolve; });
          const timedOutController = new AbortController();
          this.options.semanticTools.handler({ callId: "timed-out", tool: "connections_search", arguments: { query: "slow" }, signal: timedOutController.signal })
            .then(
              () => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "outcomes"), "timed-out:resolved\\n"),
              (error) => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "outcomes"), "timed-out:" + error.message + "\\n"),
            );
          timedOutController.abort();
          this.options.semanticTools.handler({ callId: "timed-out", tool: "connections_search", arguments: { query: "dup" }, signal: new AbortController().signal })
            .catch((error) => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "outcomes"), "timed-out-dup:" + error.message + "\\n"));
          const unresolvedAbortedController = new AbortController();
          this.options.semanticTools.handler({ callId: "aborted-before-end", tool: "search_skills", arguments: {}, signal: unresolvedAbortedController.signal })
            .catch((error) => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "outcomes"), "aborted-before-end:" + error.message + "\\n"));
          unresolvedAbortedController.abort();
          this.options.semanticTools.handler({ callId: "follow-up", tool: "list_documents", arguments: {}, signal: new AbortController().signal })
            .then((value) => {
              appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "outcomes"), "follow-up:" + JSON.stringify(value) + "\\n");
              finishTurn({ status: "completed", stopReason: "end_turn" });
            });
          return { requestId, promptStarted: Promise.resolve(), result, events: (async function*() {})() };
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({ loader, environment: { PAPERCLIP_TEST_OUTPUT_ROOT: root } });
    children.add(sidecar);
    const request = async (id: number, command: string, params: Record<string, unknown>) => {
      sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id, command, params });
      return await sidecar.next((frame) => frame.id === id);
    };
    try {
      sidecar.write(initializeRequest(1, "codex"));
      expect(await sidecar.next((frame) => frame.id === 1)).toMatchObject({ ok: true });
      expect(await request(2, "session.open", {
        agent: "codex", model: "gpt-5.6-sol", runtimeDirectory: root, workingDirectory: root,
        normalizedSessionId: "aborted-tool-session", permissionMode: "deny-all", systemInstructions: "Test aborted tool.", tools: [],
      })).toMatchObject({ ok: true });
      expect(await request(3, "run.attach", { runId: "aborted-tool-run", catalogRevision: 1, tools: [] })).toMatchObject({ ok: true });
      expect(await request(4, "turn.start", { turnId: "active-turn", message: "Run tools." })).toMatchObject({ ok: true });
      await sidecar.next((frame) => frame.eventType === "runtime.tool_called" && (frame.payload as Record<string, unknown>).callId === "follow-up");

      expect(await request(5, "tool.resolve", { turnId: "other-turn", callId: "timed-out", result: { ok: true } }))
        .toMatchObject({ ok: false, error: { code: "ACPX_TOOL_CALL_STALE" } });

      expect(await request(6, "tool.resolve", { turnId: "active-turn", callId: "timed-out", result: { connections: [] } }))
        .toMatchObject({ ok: true, result: { resolved: true } });

      expect(await request(7, "tool.resolve", { turnId: "active-turn", callId: "timed-out", result: { connections: [] } }))
        .toMatchObject({ ok: false, error: { code: "ACPX_TOOL_CALL_STALE" } });

      expect(await request(8, "tool.resolve", { turnId: "active-turn", callId: "follow-up", result: { docs: 2 } }))
        .toMatchObject({ ok: true, result: { resolved: true } });
      await sidecar.next((frame) => frame.eventType === "runtime.turn_terminal" && (frame.payload as Record<string, unknown>).status === "completed");

      expect(await request(9, "tool.resolve", { turnId: "active-turn", callId: "aborted-before-end", result: { skills: [] } }))
        .toMatchObject({ ok: false, error: { code: "ACPX_TOOL_CALL_STALE" } });

      const outcomes = readFileSync(join(root, "outcomes"), "utf8");
      expect(outcomes).toContain("timed-out:ACPX tool call was cancelled");
      expect(outcomes).toContain("timed-out-dup:ACPX tool call is duplicated");
      expect(outcomes).toContain('follow-up:{"docs":2}');
    } finally { await sidecar.close(); rmSync(root, { recursive: true, force: true }); }
  }, 15000);

  it.each(["claude", "codex"] as const)("reports %s live background tasks only on a completed Claude terminal and snapshot", async agent => {
    const root = mkdtempSync(join(tmpdir(), "acpx-background-tasks-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    const turns = [
      { state: { live: 0 }, status: "completed" },
      { state: { live: 2 }, status: "completed" },
      { state: null, status: "completed" },
      { state: { live: 0 }, status: "failed" },
      { state: { live: 0 }, status: "cancelled", plan: true },
      { state: { live: -1 }, status: "completed" },
      { throws: true, status: "completed" },
    ];
    writeFileSync(join(root, "turns.json"), JSON.stringify(turns));
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { readFileSync } from "node:fs";
      import { join } from "node:path";
      const turns = JSON.parse(readFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "turns.json"), "utf8"));
      let turn = -1;
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        backgroundTaskState() {
          const current = turns[Math.max(turn, 0)];
          if (current.throws) throw new Error("background task state unavailable");
          return current.state;
        }
        startTurn({ requestId, onPlanProposal }) {
          const current = turns[++turn];
          if (current.plan) onPlanProposal({ toolCallId: "toolu_plan", markdown: "# Plan" });
          return { requestId, promptStarted: Promise.resolve(),
            result: Promise.resolve(current.status === "failed" ? { status: "failed", error: { message: "provider failed" } } : { status: current.status }),
            events: (async function* () {})() };
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({ loader, environment: { PAPERCLIP_TEST_OUTPUT_ROOT: root } });
    children.add(sidecar);
    const model = agent === "claude" ? "claude-sonnet-5" : "gpt-5.6-sol";
    let id = 0;
    const send = async (command: string, params: Record<string, unknown>) => {
      sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: ++id, command, params });
      const sent = id;
      const reply = await sidecar.next(frame => frame.id === sent);
      expect(reply).toMatchObject({ ok: true });
      return reply.result as Record<string, unknown>;
    };
    try {
      sidecar.write(initializeRequest(++id, agent, model));
      expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
      await send("session.open", { agent, model, runtimeDirectory: root, workingDirectory: root,
        normalizedSessionId: "background-session", permissionMode: "deny-all", systemInstructions: "Test background tasks.", tools: [] });
      await send("run.attach", { runId: "background-run", catalogRevision: 1, tools: [] });
      const observed: Array<{ terminal: unknown; snapshot: unknown }> = [];
      for (const [index] of turns.entries()) {
        const turnId = `turn-${index + 1}`;
        await send("turn.start", { turnId, message: "Work." });
        const terminal = await sidecar.next(frame => frame.eventType === "runtime.turn_terminal" && frame.turnId === turnId);
        const snapshot = await send("session.snapshot", {});
        observed.push({ terminal: (terminal.payload as Record<string, unknown>).backgroundTasks, snapshot: snapshot.backgroundTasks });
      }
      expect(observed).toEqual([
        { terminal: { live: 0 }, snapshot: { live: 0 } },
        agent === "claude"
          ? { terminal: { live: 2 }, snapshot: { live: 2 } }
          : { terminal: undefined, snapshot: undefined },
        { terminal: undefined, snapshot: undefined },
        { terminal: undefined, snapshot: { live: 0 } },
        { terminal: undefined, snapshot: { live: 0 } },
        { terminal: undefined, snapshot: undefined },
        { terminal: undefined, snapshot: undefined },
      ]);
    } finally { await sidecar.close(); children.delete(sidecar); rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  it("completes a Claude sidecar turn across 30s in-flight compaction keepalives and still aborts a real compaction loop on a later turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-claude-compaction-keepalive-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      let turnIndex = 0;
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        async interruptActiveTurn(reason) {
          appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "interrupts.log"), String(reason) + "\\n");
          this._resolveTurn?.({ status: "cancelled", stopReason: "cancelled" });
        }
        startTurn({ requestId }) {
          const current = ++turnIndex;
          let resolveTurn;
          const result = new Promise((resolve) => { resolveTurn = resolve; this._resolveTurn = resolve; });
          const events = (async function* () {
            if (current === 1) {
              yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: "Compacting..." };
              yield { type: "text_delta", stream: "thought", tag: "agent_thought_chunk", text: "Background subagent thought." };
              yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: "Compacting..." };
              yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: "\\n\\nCompacting completed." };
              yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", messageId: "msg_1", text: "All ten frames render." };
              resolveTurn({ status: "completed", stopReason: "end_turn" });
              return;
            }
            yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: "Compacting..." };
            yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: "\\n\\nCompacting completed." };
            yield { type: "text_delta", stream: "output", tag: "agent_message_chunk", text: "Compacting..." };
          })();
          return { requestId, promptStarted: Promise.resolve(), result, events };
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({ loader, environment: { PAPERCLIP_TEST_OUTPUT_ROOT: root } });
    children.add(sidecar);
    let id = 0;
    const send = async (command: string, params: Record<string, unknown>) => {
      sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: ++id, command, params });
      const sent = id;
      const reply = await sidecar.next(frame => frame.id === sent);
      expect(reply).toMatchObject({ ok: true });
      return reply.result as Record<string, unknown>;
    };
    try {
      sidecar.write(initializeRequest(++id, "claude", "claude-fable-5-2"));
      expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
      await send("session.open", {
        agent: "claude", model: "claude-fable-5-2", runtimeDirectory: root, workingDirectory: root,
        normalizedSessionId: "compaction-keepalive-session", permissionMode: "approve-all", systemInstructions: "Render frames.", tools: [],
      });
      await send("run.attach", { runId: "compaction-keepalive-run", catalogRevision: 1, tools: [] });

      await send("turn.start", { turnId: "turn-1", message: "Render Phase 1." });
      const firstNotice1 = await sidecar.next(frame => frame.eventType === "runtime.event" && frame.turnId === "turn-1"
        && (frame.payload as Record<string, unknown>).type === "provider_notice");
      const keepaliveNotice1 = await sidecar.next(frame => frame.eventType === "runtime.event" && frame.turnId === "turn-1"
        && (frame.payload as Record<string, unknown>).type === "provider_notice");
      const completedNotice1 = await sidecar.next(frame => frame.eventType === "runtime.event" && frame.turnId === "turn-1"
        && (frame.payload as Record<string, unknown>).type === "provider_notice");
      const terminal1 = await sidecar.next(frame => frame.eventType === "runtime.turn_terminal" && frame.turnId === "turn-1");
      expect(firstNotice1.payload).toMatchObject({ noticeKey: "compaction-1", details: [{ name: "Phase", value: "running" }] });
      expect(keepaliveNotice1.payload).toMatchObject({ noticeKey: "compaction-1", details: [{ name: "Phase", value: "running" }] });
      expect(completedNotice1.payload).toMatchObject({ noticeKey: "compaction-1", details: [{ name: "Phase", value: "completed" }] });
      expect(terminal1.payload).toMatchObject({ status: "completed" });
      expect(existsSync(join(root, "interrupts.log"))).toBe(false);

      await send("turn.start", { turnId: "turn-2", message: "Continue." });
      const terminal2 = await sidecar.next(frame => frame.eventType === "runtime.turn_terminal" && frame.turnId === "turn-2");
      expect(terminal2.payload).toMatchObject({
        status: "failed",
        error: { code: "context_window_exhausted", retryable: false },
      });
      expect(readFileSync(join(root, "interrupts.log"), "utf8").trim()).toBe("context_window_exhausted");
    } finally { await sidecar.close(); children.delete(sidecar); rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  it("withholds the quiet Claude state once the tool-use ledger cannot fit another full turn", () => {
    const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    const start = source.indexOf("function sidecarBackgroundTasks(");
    const end = source.indexOf("async function waitForTool(", start);
    expect(start).toBeGreaterThan(0);
    const load = (agent: string | null, room: boolean | null) => new Function("initializedAgent", "toolUseAdmission", "readGeneratedAcpxBackgroundTasks",
      `${stripTypeScriptTypes(source.slice(start, end))}; return sidecarBackgroundTasks;`)(
      agent, room === null ? null : { hasRoomForAnotherTurn: () => room }, readGeneratedAcpxBackgroundTasks);
    const quietHost = { backgroundTaskState: () => ({ live: 0 }) };
    const liveHost = { backgroundTaskState: () => ({ live: 2 }) };
    expect(load(null, true)(quietHost)).toBeNull();
    expect(load("claude", true)(quietHost)).toEqual({ live: 0 });
    expect(load("claude", true)(liveHost)).toEqual({ live: 2 });
    expect(load("claude", false)(quietHost)).toBeNull();
    expect(load("claude", null)(quietHost)).toBeNull();
    expect(load("codex", null)(quietHost)).toEqual({ live: 0 });
    expect(load("antigravity", null)(quietHost)).toEqual({ live: 0 });
    expect(load("codex", null)(liveHost)).toBeNull();
  });

  it.each(["claude", "codex"] as const)("binds %s tool calls to the turn that announced their tool use", async agent => {
    const root = mkdtempSync(join(tmpdir(), "acpx-tool-use-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    const script = [
      [{ announce: "toolu_A" }, { call: "announced", toolUseId: "toolu_A" }, { await: "announced" },
        { call: "early", toolUseId: "toolu_B" }, { sleep: 50 }, { announce: "toolu_B" }, { await: "early" },
        { call: "missing" }, { await: "missing" },
        { announce: "toolu_C" },
        { call: "unannounced", toolUseId: "toolu_D" }, { sleep: 20 }],
      [{ call: "previous-turn", toolUseId: "toolu_C" }, { call: "reused", toolUseId: "toolu_A" }, { await: "reused" },
        { announce: "toolu_agent" }, { announce: "toolu_child", parentToolUseId: "toolu_agent" },
        { call: "subagent", toolUseId: "toolu_child" }, { await: "subagent" }, { sleep: 20 }],
    ];
    writeFileSync(join(root, "script.json"), JSON.stringify(script));
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      const root = process.env.PAPERCLIP_TEST_OUTPUT_ROOT;
      const script = JSON.parse(readFileSync(join(root, "script.json"), "utf8"));
      let turn = 0, rpc = 0;
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          const handler = this.options.semanticTools.handler, steps = script[turn++], calls = new Map();
          return { requestId, promptStarted: Promise.resolve(), result: Promise.resolve({ status: "completed" }),
            events: (async function* () {
              for (const step of steps) {
                if (step.announce) yield { type: "tool_call", tag: "tool_call", toolCallId: step.announce, title: "paperclip", status: "pending",
                  ...(step.parentToolUseId ? { _meta: { claudeCode: { parentToolUseId: step.parentToolUseId } } } : {}) };
                if (step.call) calls.set(step.call, handler({ callId: String(++rpc), tool: "call_api", arguments: {}, signal: new AbortController().signal,
                    ...(step.toolUseId ? { providerToolUseId: step.toolUseId } : {}) })
                  .then(() => appendFileSync(join(root, "outcomes"), step.call + ":resolved\\n"),
                    error => appendFileSync(join(root, "outcomes"), step.call + ":" + error.message + "\\n")));
                if (step.await) await calls.get(step.await);
                if (step.sleep) await new Promise(resolve => setTimeout(resolve, step.sleep));
              }
            })() };
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({ loader, environment: { PAPERCLIP_TEST_OUTPUT_ROOT: root } });
    children.add(sidecar);
    const model = agent === "claude" ? "claude-sonnet-5" : "gpt-5.6-sol";
    let id = 0;
    const send = async (command: string, params: Record<string, unknown>) => {
      sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: ++id, command, params });
      const sent = id;
      expect(await sidecar.next(frame => frame.id === sent)).toMatchObject({ ok: true });
    };
    const resolveCall = async (turnId: string, callId: string) => {
      await sidecar.next(frame => frame.eventType === "runtime.tool_called" && (frame.payload as Record<string, unknown>).callId === callId);
      await send("tool.resolve", { turnId, callId, result: { ok: true } });
    };
    const outcomes = () => Object.fromEntries(readFileSync(join(root, "outcomes"), "utf8").trim().split("\n")
      .map(line => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)]));
    try {
      sidecar.write(initializeRequest(++id, agent, model));
      expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
      await send("session.open", { agent, model, runtimeDirectory: root, workingDirectory: root,
        normalizedSessionId: "tool-use-session", permissionMode: "deny-all", systemInstructions: "Test tool-use binding.", tools: [] });
      await send("run.attach", { runId: "tool-use-run", catalogRevision: 1, tools: [] });
      await send("turn.start", { turnId: "turn-1", message: "First turn." });
      if (agent === "claude") {
        await resolveCall("turn-1", "tool-use:toolu_A");
        await resolveCall("turn-1", "tool-use:toolu_B");
      } else {
        for (const callId of ["1", "2", "3"]) await resolveCall("turn-1", callId);
      }
      expect(await sidecar.next(frame => frame.eventType === "runtime.turn_terminal")).toMatchObject({ turnId: "turn-1" });
      await send("turn.start", { turnId: "turn-2", message: "Second turn." });
      if (agent === "claude") await resolveCall("turn-2", "tool-use:toolu_child");
      else for (const callId of ["5", "6", "7"]) await resolveCall("turn-2", callId);
      expect(await sidecar.next(frame => frame.eventType === "runtime.turn_terminal")).toMatchObject({ turnId: "turn-2" });
      await vi.waitFor(() => expect(Object.keys(outcomes())).toHaveLength(7));
      if (agent === "claude") {
        expect(outcomes()).toEqual({
          announced: "resolved", early: "resolved", subagent: "resolved",
          missing: "Paperclip tool call has no provider tool-use identity",
          unannounced: "Paperclip tool call was not announced in the active turn",
          "previous-turn": "Paperclip tool call was not announced in the active turn",
          reused: "Paperclip tool call reused a provider tool-use identity",
        });
        expect(sidecar.pending(frame => frame.eventType === "runtime.tool_called")).toBe(0);
      } else {
        expect(outcomes()).toMatchObject({ announced: "resolved", early: "resolved", missing: "resolved",
          "previous-turn": "resolved", reused: "resolved", subagent: "resolved",
          unannounced: "ACPX turn became terminal" });
      }
    } finally { await sidecar.close(); rmSync(root, { recursive: true, force: true }); }
  }, 15000);

  it("forwards large app-tool arguments intact and refuses only a call over the tool-call limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-large-arguments-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          for (const [callId, bytes] of [["inline-file", 200 * 1024], ["oversized-file", 300 * 1024]]) {
            const content = Array.from({ length: bytes }, (_, index) => String.fromCharCode(97 + index % 26)).join("");
            this.options.semanticTools.handler({callId, tool:"app_deploy_create_0123456789ab", arguments:{files:[{path:"site/index.html", content}]}, signal:new AbortController().signal})
              .then(() => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":resolved\\n"),
                error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":"+error.message+"\\n"));
          }
          this.options.semanticTools.handler({callId:"lone-surrogate", tool:"app_deploy_create_0123456789ab", arguments:{note:"half \\ud83d emoji"}, signal:new AbortController().signal})
            .then(() => undefined, error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), "lone-surrogate:"+error.message+"\\n"));
          return {requestId, promptStarted:Promise.resolve(), result:this.result, events:(async function*(){})()};
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = async (id:number, command:string, params:Record<string,unknown>) => {
      sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
      expect(await sidecar.next(frame=>frame.id === id)).toMatchObject({ok:true});
    };
    const expected = Array.from({ length: 200 * 1024 }, (_, index) => String.fromCharCode(97 + index % 26)).join("");
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      await send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"large-arguments-session",permissionMode:"deny-all",systemInstructions:"Test large arguments.",tools:[]});
      await send(3,"run.attach",{runId:"large-arguments-run",catalogRevision:1,tools:[]});
      await send(4,"turn.start",{turnId:"large-arguments-turn",message:"Deploy the site."});
      const called = await sidecar.next(frame=>frame.eventType === "runtime.tool_called");
      expect(called.payload).toEqual({callId:"inline-file",operationId:"app_deploy_create_0123456789ab",
        input:{files:[{path:"site/index.html",content:expected}]}});
      await vi.waitFor(() => expect(readFileSync(join(root,"outcomes"),"utf8"))
        .toContain("oversized-file:ACPX tool arguments exceed the 256 KiB tool-call limit"));
      const replaced = await sidecar.next(frame=>frame.eventType === "runtime.tool_called");
      expect(replaced.payload).toEqual({callId:"lone-surrogate",operationId:"app_deploy_create_0123456789ab",input:{note:"half \uFFFD emoji"}});
      expect(sidecar.pending(frame=>frame.eventType === "runtime.tool_called")).toBe(0);
      await send(5,"tool.resolve",{turnId:"large-arguments-turn",callId:"inline-file",result:{deployed:true}});
      await vi.waitFor(() => expect(readFileSync(join(root,"outcomes"),"utf8")).toContain("inline-file:resolved"));
    } finally { await sidecar.close(); rmSync(root,{recursive:true,force:true}); }
  }, 15000);

  it("rejects depth-over-limit ACPX tool arguments as a tool error and allows corrected calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-deep-arguments-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          let deep = {};
          for (let depth = 0; depth < 65; depth += 1) deep = { child: deep };
          this.options.semanticTools.handler({callId:"too-deep", tool:"run_paperclip_script", arguments:deep, signal:new AbortController().signal})
            .then(() => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), "too-deep:resolved\\n"),
              error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), "too-deep:"+error.message+"\\n"));
          this.options.semanticTools.handler({callId:"corrected", tool:"run_paperclip_script", arguments:{code:"return 1;"}, signal:new AbortController().signal})
            .then(() => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), "corrected:resolved\\n"),
              error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), "corrected:"+error.message+"\\n"));
          return {requestId, promptStarted:Promise.resolve(), result:this.result, events:(async function*(){})()};
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = async (id:number, command:string, params:Record<string,unknown>) => {
      sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
      expect(await sidecar.next(frame=>frame.id === id)).toMatchObject({ok:true});
    };
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      await send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"deep-arguments-session",permissionMode:"deny-all",systemInstructions:"Test deep arguments.",tools:[]});
      await send(3,"run.attach",{runId:"deep-arguments-run",catalogRevision:1,tools:[]});
      await send(4,"turn.start",{turnId:"deep-arguments-turn",message:"Run script."});
      await vi.waitFor(() => expect(readFileSync(join(root,"outcomes"),"utf8"))
        .toContain("too-deep:ACPX tool arguments exceed the 64-level canonical JSON depth limit"));
      const called = await sidecar.next(frame=>frame.eventType === "runtime.tool_called");
      expect(called.payload).toEqual({callId:"corrected",operationId:"run_paperclip_script",input:{code:"return 1;"}});
      expect(sidecar.pending(frame=>frame.eventType === "runtime.tool_called")).toBe(0);
      await send(5,"tool.resolve",{turnId:"deep-arguments-turn",callId:"corrected",result:{ok:true}});
      await vi.waitFor(() => expect(readFileSync(join(root,"outcomes"),"utf8")).toContain("corrected:resolved"));
    } finally { await sidecar.close(); rmSync(root,{recursive:true,force:true}); }
  }, 15000);

  it("finishes cleanup when the controller closed the output pipe before shutdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-shutdown-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          for (const callId of ["resolved", "cancelled", "pending-1", "pending-2"]) {
            const controller = new AbortController();
            this.options.semanticTools.handler({callId, tool:"call_api", arguments:{secret:"PRIVATE_REQUEST_BODY"}, signal:controller.signal})
              .then(() => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":resolved\\n"),
                error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":"+error.message+"\\n"));
            if (callId === "cancelled") controller.abort();
          }
          return {requestId, promptStarted:Promise.resolve(), result:this.result, events:(async function*(){})()};
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = async (id:number, command:string, params:Record<string,unknown>) => {
      sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
      expect(await sidecar.next(frame=>frame.id === id)).toMatchObject({ok:true});
    };
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      await send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"shutdown-session",permissionMode:"deny-all",systemInstructions:"Test shutdown.",tools:[]});
      await send(3,"run.attach",{runId:"shutdown-run",catalogRevision:1,tools:[]});
      await send(4,"turn.start",{turnId:"shutdown-turn",message:"Test pending calls."});
      await sidecar.next(frame=>frame.eventType === "runtime.tool_called" && (frame.payload as Record<string,unknown>).callId === "pending-2");
      sidecar.closeOutput();
      await expect(sidecar.shutdown("stdin")).resolves.toEqual({code:1, signal:null});
      expect(sidecar.stderr()).toContain("sidecar_shutdown_requested");
      expect(sidecar.stderr()).not.toMatch(/Unhandled 'error' event|EPIPE/);
      const outcomes = readFileSync(join(root,"outcomes"),"utf8");
      expect(outcomes).toContain("pending-1:sidecar stdin closed");
      expect(outcomes).toContain("pending-2:sidecar stdin closed");
      expect(JSON.parse(readFileSync(join(root,"provider-cleanup.json"),"utf8"))).toMatchObject({closeCount:1,code:0});
    } finally { await sidecar.close(); rmSync(root,{recursive:true,force:true}); }
  }, 15000);

  it("shuts down and finishes cleanup when the controller output pipe closes mid-turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-shutdown-"));
    const loader = join(root, "loader.mjs"), fixture = join(root, "host.mjs");
    const base = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(fixture, `import { AcpxRuntimeHost as Base } from ${JSON.stringify(base)};
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      export class AcpxRuntimeHost extends Base {
        static async open(options) { const host = await Base.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) {
          for (const callId of ["resolved", "cancelled", "pending-1", "pending-2"]) {
            const controller = new AbortController();
            this.options.semanticTools.handler({callId, tool:"call_api", arguments:{secret:"PRIVATE_REQUEST_BODY"}, signal:controller.signal})
              .then(() => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":resolved\\n"),
                error => appendFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT,"outcomes"), callId+":"+error.message+"\\n"));
            if (callId === "cancelled") controller.abort();
          }
          return {requestId, promptStarted:Promise.resolve(), result:this.result, events:(async function*(){})()};
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module"; import { pathToFileURL } from "node:url";
      registerHooks({resolve(specifier,context,next){
        if(context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return {url:pathToFileURL(${JSON.stringify(fixture)}).href,shortCircuit:true};
        return next(specifier,context);
      }});`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = async (id:number, command:string, params:Record<string,unknown>) => {
      sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
      expect(await sidecar.next(frame=>frame.id === id)).toMatchObject({ok:true});
    };
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      await send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"shutdown-session",permissionMode:"deny-all",systemInstructions:"Test shutdown.",tools:[]});
      await send(3,"run.attach",{runId:"shutdown-run",catalogRevision:1,tools:[]});
      await send(4,"turn.start",{turnId:"shutdown-turn",message:"Test pending calls."});
      await sidecar.next(frame=>frame.eventType === "runtime.tool_called" && (frame.payload as Record<string,unknown>).callId === "pending-2");
      sidecar.closeOutput();
      sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id:5,command:"tool.resolve",
        params:{turnId:"shutdown-turn",callId:"resolved",result:{private:"PRIVATE_RESPONSE_BODY"}}});
      await expect(sidecar.exited()).resolves.toEqual({code:1, signal:null});
      expect(sidecar.stderr()).toContain("sidecar_shutdown_requested");
      expect(sidecar.stderr()).not.toMatch(/Unhandled 'error' event|EPIPE/);
      const outcomes = readFileSync(join(root,"outcomes"),"utf8");
      expect(outcomes).toContain("pending-1:ACPX sidecar output failed");
      expect(outcomes).toContain("pending-2:ACPX sidecar output failed");
      expect(JSON.parse(readFileSync(join(root,"provider-cleanup.json"),"utf8"))).toMatchObject({closeCount:1,code:0});
    } finally { await sidecar.close(); rmSync(root,{recursive:true,force:true}); }
  }, 15000);

  it("keeps session admission closed while any cleanup owner remains", () => {
    const cleanup = Promise.resolve();

    expect(hasSidecarSessionOwnership(null, null, null)).toBe(false);
    expect(hasSidecarSessionOwnership({}, null, null)).toBe(true);
    expect(hasSidecarSessionOwnership(null, cleanup, null)).toBe(true);
    expect(hasSidecarSessionOwnership(null, null, cleanup)).toBe(true);
  });

  it("allows only an explicit cleanup retry to reach a retained host", () => {
    const host = { identity: () => ({ kind: "acpx" }) };
    const cleanup = new Promise<void>(() => undefined);

    expect(() => requireSidecarCommandHost(host, cleanup)).toThrow(
      "cleanup is in progress",
    );
    expect(
      requireSidecarCommandHost(host, cleanup, { allowCleanupRetry: true }),
    ).toBe(host);
    expect(() =>
      requireSidecarCommandHost(null, cleanup, { allowCleanupRetry: true }),
    ).toThrow("session is not open");
  });

  it("closes an opened host when post-open verification fails", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const host = {
      identity: () => ({ kind: "acpx" }),
      status: vi.fn().mockRejectedValue(new Error("status failed")),
      close,
    };

    await expect(verifyOpenedAcpxSidecarHost(host, () => ({}))).rejects.toThrow(
      "status failed",
    );
    expect(close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith({
      reason: "ACPX session open verification failed",
    });
  });

  it("bounds failed-admission cleanup when the host does not settle", async () => {
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const close = vi.fn(() => cleanup);
    const retainCleanup = vi.fn();
    const host = {
      identity: () => ({ kind: "acpx" }),
      status: vi.fn().mockRejectedValue(new Error("status failed")),
      close,
    };

    await expect(
      verifyOpenedAcpxSidecarHost(host, () => ({}), 1, retainCleanup),
    ).rejects.toThrow("verification and provider cleanup failed");
    expect(close).toHaveBeenCalledOnce();
    expect(retainCleanup).toHaveBeenCalledWith(cleanup);
    finishCleanup();
    await cleanup;
  });

  it("bounds shutdown waiting without releasing retained cleanup ownership", async () => {
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });

    await expect(awaitSidecarCleanupWithin(cleanup, 1)).resolves.toBe(
      "deferred",
    );
    let settled = false;
    void cleanup.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    finishCleanup();
    await cleanup;
    expect(settled).toBe(true);
    await expect(awaitSidecarCleanupWithin(cleanup, 1)).resolves.toBe(
      "settled",
    );
  });

  it("preserves retained cleanup failure for shutdown accounting", async () => {
    const failure = new Error("provider cleanup failed");
    await expect(
      observeSidecarCleanupWithin(Promise.reject(failure), 1),
    ).resolves.toEqual({ status: "failed", error: failure });
    await expect(
      observeSidecarCleanupWithin(new Promise<void>(() => undefined), 1),
    ).resolves.toEqual({ status: "deferred" });
  });

  it("preserves failed-admission rejection until every cleanup settles", async () => {
    let finishCleanup!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const retained = combineSidecarAdmissionCleanups([
      Promise.reject(new Error("provider survived termination")),
      pending,
    ]);
    let settled = false;
    void retained.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await Promise.resolve();
    expect(settled).toBe(false);
    finishCleanup();
    await expect(retained).rejects.toThrow(
      "did not release provider ownership",
    );
  });

  it("bounds active-host cleanup during sidecar shutdown", async () => {
    const cleanup = new Promise<void>(() => undefined);
    const close = vi.fn(() => cleanup);
    const retainCleanup = vi.fn();

    await expect(
      closeActiveSidecarHostWithin({ close }, "SIGTERM", 1, retainCleanup),
    ).resolves.toBe("deferred");
    expect(close).toHaveBeenCalledWith({ reason: "SIGTERM" });
    expect(retainCleanup).toHaveBeenCalledWith(cleanup);
  });

  it("bounds command cleanup without replacing its exact owner", async () => {
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const close = vi.fn(() => cleanup);
    const retainCleanup = vi.fn();

    await expect(
      closeSidecarHostForCommand({ close }, "session close", 1, retainCleanup),
    ).rejects.toThrow("cleanup exceeded its command timeout");
    expect(close).toHaveBeenCalledOnce();
    expect(retainCleanup).toHaveBeenCalledWith(cleanup);

    finishCleanup();
    await cleanup;
  });

  it("preserves a settled command cleanup failure", async () => {
    const cleanup = Promise.reject(new Error("runtime close failed"));
    await expect(
      closeSidecarHostForCommand({ close: () => cleanup }, "session close", 10),
    ).rejects.toThrow("runtime close failed");
  });

  it("recovers a rejected active-host cleanup sequentially", async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("first close failed"))
      .mockResolvedValue(undefined);
    const host = { close };
    const initialCleanup = host.close();

    await expect(
      recoverSidecarHostCleanup(host, initialCleanup),
    ).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("bounds repeated active-host cleanup failures", async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error("close failed"));
    const host = { close };
    const initialCleanup = host.close();

    await expect(
      recoverSidecarHostCleanup(host, initialCleanup),
    ).rejects.toThrow("close failed");
    expect(close).toHaveBeenCalledTimes(4);
  });

  it("retains a pending cleanup owner after a command retry succeeds", async () => {
    let finishPending!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishPending = resolve;
    });
    const successfulRetry = Promise.resolve();
    const owner = combineSidecarHostCleanups([pending, successfulRetry]);
    let settled = false;
    void owner.then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    finishPending();
    await expect(owner).resolves.toBeUndefined();
  });

  it("accepts a coalesced rejection after sequential recovery succeeds", async () => {
    let rejectCoalesced!: (error: unknown) => void;
    const coalesced = new Promise<void>((_resolve, reject) => {
      rejectCoalesced = reject;
    });
    const close = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(coalesced)
      .mockReturnValueOnce(coalesced)
      .mockResolvedValue(undefined);
    const host = { close };
    const recoveredPrior = recoverSidecarHostCleanup(host, host.close());
    const owner = recoverAndCombineSidecarHostCleanup(
      host,
      host.close(),
      recoveredPrior,
    );
    let settled = false;
    void owner
      .finally(() => {
        settled = true;
      })
      .catch(() => undefined);

    await Promise.resolve();
    expect(settled).toBe(false);
    rejectCoalesced(new Error("coalesced close failed before recovery"));
    await expect(owner).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(4);
  });

  it("rejects when every active-host cleanup owner fails", async () => {
    const owner = combineSidecarHostCleanups([
      Promise.reject(new Error("recovery exhausted")),
      Promise.reject(new Error("retry failed")),
    ]);

    await expect(owner).rejects.toThrow("did not release provider ownership");
  });

  it("accepts a later recovery after an older owner exhausts", async () => {
    await expect(
      combineSidecarHostCleanups([
        Promise.reject(new Error("older recovery exhausted")),
        Promise.resolve(),
      ]),
    ).resolves.toBeUndefined();
  });

  it("does not escalate a superseded cleanup owner failure", async () => {
    let rejectOlder!: (error: unknown) => void;
    const older = new Promise<void>((_resolve, reject) => {
      rejectOlder = reject;
    });
    const replacement = combineSidecarHostCleanups([
      older,
      Promise.resolve(),
    ]);
    const reportFailure = vi.fn();
    void older.catch((error: unknown) => {
      reportAuthoritativeSidecarHostCleanupFailure(
        false,
        replacement,
        older,
        error,
        reportFailure,
      );
    });

    rejectOlder(new Error("older recovery exhausted"));
    await expect(replacement).resolves.toBeUndefined();
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it("escalates only an authoritative cleanup owner's terminal failure", async () => {
    const owner = combineSidecarHostCleanups([
      Promise.reject(new Error("older recovery exhausted")),
      Promise.reject(new Error("replacement recovery exhausted")),
    ]);
    const reportFailure = vi.fn();

    await owner.catch((error: unknown) => {
      reportAuthoritativeSidecarHostCleanupFailure(
        false,
        owner,
        owner,
        error,
        reportFailure,
      );
    });
    expect(reportFailure).toHaveBeenCalledOnce();
    expect(reportFailure.mock.calls[0]?.[0]).toBeInstanceOf(AggregateError);

    reportAuthoritativeSidecarHostCleanupFailure(
      true,
      owner,
      owner,
      new Error("shutdown cleanup failed"),
      reportFailure,
    );
    expect(reportFailure).toHaveBeenCalledOnce();
  });

  it("bounds status verification before cleaning up the opened host", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const host = {
      identity: () => ({ kind: "acpx" }),
      status: vi.fn(() => new Promise<never>(() => undefined)),
      close,
    };

    await expect(
      verifyOpenedAcpxSidecarHost(host, () => ({}), 1),
    ).rejects.toThrow("status read exceeded its timeout");
    expect(close).toHaveBeenCalledOnce();
  });

  it("bounds ordinary status reads so serialized shutdown can proceed", async () => {
    const host = {
      status: vi.fn(() => new Promise<never>(() => undefined)),
    };

    await expect(readSidecarHostStatusWithin(host, 1)).rejects.toThrow(
      "status read exceeded its timeout",
    );
  });

  it("validates a complete run attachment before it can be committed", () => {
    let attachedRunId: string | null = null;
    const attach = (params: Record<string, unknown>) => {
      const attachment = parseAcpxRunAttachment(params);
      attachedRunId = attachment.runId;
      return attachment;
    };

    expect(() => attach({ runId: "run-1", catalogRevision: 0 })).toThrow(
      "catalogRevision must be a positive integer",
    );
    expect(attachedRunId).toBeNull();
    expect(attach({ runId: "run-1", catalogRevision: 2 })).toEqual({
      runId: "run-1",
      catalogRevision: 2,
    });
    expect(attachedRunId).toBe("run-1");
  });

  it("rebinds a prepared sidecar to another run only before its first turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "acpx-run-rebind-"));
    const loader = join(root, "provider-loader.mjs"), host = join(root, "rebind-host.mjs");
    const baseHost = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    writeFileSync(host, `import { AcpxRuntimeHost as BaseHost } from ${JSON.stringify(baseHost)};
      export class AcpxRuntimeHost extends BaseHost {
        static async open(options) { const host = await BaseHost.open(options); Object.setPrototypeOf(host, this.prototype); return host; }
        startTurn({ requestId }) { return { requestId, promptStarted: Promise.resolve(),
          result: Promise.resolve({ status: "completed" }), events: (async function* () {})() }; }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module";
      import { pathToFileURL } from "node:url";
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return { url: pathToFileURL(${JSON.stringify(host)}).href, shortCircuit: true };
        return next(specifier, context);
      } });`);
    const sidecar = new SidecarProcess({loader, environment:{PAPERCLIP_TEST_OUTPUT_ROOT:root}});
    children.add(sidecar);
    const send = (id:number, command:string, params:Record<string,unknown>) => sidecar.write({protocolVersion:ACPX_SIDECAR_PROTOCOL_VERSION,id,command,params});
    try {
      sidecar.write(initializeRequest(1,"codex"));
      expect(await sidecar.next(frame=>frame.id === 1)).toMatchObject({ok:true});
      send(2,"session.open",{agent:"codex",model:"gpt-5.6-sol",runtimeDirectory:root,workingDirectory:root,
        normalizedSessionId:"rebind-session",permissionMode:"deny-all",systemInstructions:"Complete the local fixture turn.",tools:[]});
      expect(await sidecar.next(frame=>frame.id === 2)).toMatchObject({ok:true});
      send(3,"run.attach",{runId:"parked-run",catalogRevision:1,tools:[]});
      expect(await sidecar.next(frame=>frame.id === 3)).toMatchObject({ok:true,result:{runId:"parked-run"}});
      send(4,"run.attach",{runId:"next-run",catalogRevision:1,tools:[]});
      expect(await sidecar.next(frame=>frame.id === 4)).toMatchObject({ok:true,result:{runId:"next-run"}});
      send(5,"session.snapshot",{});
      expect(await sidecar.next(frame=>frame.id === 5)).toMatchObject({ok:true,result:{runId:"next-run",turnId:null}});
      send(6,"turn.start",{turnId:"next-turn",message:"Complete the fixture turn."});
      expect(await sidecar.next(frame=>frame.id === 6)).toMatchObject({ok:true});
      expect(await sidecar.next(frame=>frame.eventType === "runtime.turn_terminal"))
        .toMatchObject({runId:"next-run",turnId:"next-turn",payload:{status:"completed"}});
      send(7,"run.attach",{runId:"later-run",catalogRevision:1,tools:[]});
      expect(await sidecar.next(frame=>frame.id === 7)).toMatchObject({ok:false,
        error:{message:"cannot attach another run after this sidecar started a turn"}});
      send(8,"session.snapshot",{});
      expect(await sidecar.next(frame=>frame.id === 8)).toMatchObject({ok:true,result:{runId:"next-run",turnId:null}});
    } finally {await sidecar.close();children.delete(sidecar);rmSync(root,{recursive:true,force:true});}
  }, 15_000);

  it.each([
    ["antigravity", "gemini-3.8-pro-high", { providerPolicy: { readOnly: false } }],
    ["grok", "grok-4.3-beta", {}],
    ["copilot", "claude-sonnet-4.6", { providerPolicy: { readOnly: false } }],
    ["kimi", "kimi-k2.5", { providerPolicy: { readOnly: false } }],
    ["pi", "anthropic/claude-sonnet-4-6", { piThinkingLevel: "high", providerPolicy: { readOnly: false } }],
    ["claude", "claude-sonnet-5", {}],
  ] as const)("rebinds a quiet %s sidecar across runs in-process over the real HTTP MCP bridge (including reconnected clients restarting request ids) and fails closed when background work is unknown", async (agent, model, extraOpen) => {
    const root = mkdtempSync(join(tmpdir(), `acpx-quiet-rebind-${agent}-`));
    const loader = join(root, "provider-loader.mjs"), host = join(root, "quiet-rebind-host.mjs");
    const baseHost = new URL("../test-support/acpx-blocked-output-host.mjs", import.meta.url).href;
    const bridgeModule = new URL("../drivers/runner-tool-bridge.ts", import.meta.url).href;
    writeFileSync(join(root, "bg.json"), JSON.stringify({ live: 0 }));
    writeFileSync(host, `import { AcpxRuntimeHost as BaseHost } from ${JSON.stringify(baseHost)};
      import { startRunnerToolBridge } from ${JSON.stringify(bridgeModule)};
      import { readFileSync } from "node:fs";
      import { join } from "node:path";
      let turnCount = 0;
      export class AcpxRuntimeHost extends BaseHost {
        static async open(options) {
          const h = await BaseHost.open(options);
          Object.setPrototypeOf(h, this.prototype);
          h.bridge = await startRunnerToolBridge({
            ...options.semanticTools,
            preserveToolNames: true,
            ...(options.agent === "claude" ? { providerToolUseIdMetaKey: "claudecode/toolUseId" } : {}),
          });
          return h;
        }
        async close(input) {
          await this.bridge?.close();
          return await super.close(input);
        }
        backgroundTaskState() { return JSON.parse(readFileSync(join(process.env.PAPERCLIP_TEST_OUTPUT_ROOT, "bg.json"), "utf8")); }
        startTurn({ requestId }) {
          const n = ++turnCount;
          const bridge = this.bridge;
          const isClaude = this.options.agent === "claude";
          let finishResult;
          const result = new Promise(resolve => { finishResult = resolve; });
          const events = (async function* () {
            // Simulate a reconnecting HTTP MCP client on every turn that re-runs
            // initialize and restarts JSON-RPC tool-call request ids at 1.
            const initRes = await fetch(bridge.url, {
              method: "POST",
              headers: { Authorization: "Bearer " + bridge.secret, "Content-Type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize" }),
            });
            const mcpSessionId = initRes.headers.get("mcp-session-id");
            const callOverHttp = async (rpcId, args, toolUseId) => {
              const res = await fetch(bridge.url, {
                method: "POST",
                headers: {
                  Authorization: "Bearer " + bridge.secret,
                  "Content-Type": "application/json",
                  ...(mcpSessionId ? { "Mcp-Session-Id": mcpSessionId } : {}),
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpcId,
                  method: "tools/call",
                  params: {
                    name: "call_api",
                    arguments: args,
                    ...(isClaude ? { _meta: { "claudecode/toolUseId": toolUseId } } : {}),
                  },
                }),
              });
              const body = await res.json();
              if (body.error || body.result?.isError) {
                throw new Error("HTTP MCP call failed: " + JSON.stringify(body));
              }
            };
            const firstUse = "toolu_rebind_" + n + "_a";
            yield { type: "tool_call", text: "call", tag: "tool_call", toolCallId: firstUse, title: "mcp__paperclip__call_api", status: "pending" };
            await callOverHttp(1, { mode: "same-across-turns" }, firstUse);
            const secondUse = "toolu_rebind_" + n + "_b";
            yield { type: "tool_call", text: "call", tag: "tool_call", toolCallId: secondUse, title: "mcp__paperclip__call_api", status: "pending" };
            await callOverHttp(2, { mode: "per-turn", n }, secondUse);
            finishResult({ status: "completed", stopReason: "end_turn" });
          })();
          return { requestId, promptStarted: Promise.resolve(), result, events };
        }
      }`);
    writeFileSync(loader, `import { registerHooks } from "node:module";
      import { pathToFileURL } from "node:url";
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.includes("/acpx-runtime-sidecar.") && specifier.endsWith("/runtime-host.js"))
          return { url: pathToFileURL(${JSON.stringify(host)}).href, shortCircuit: true };
        return next(specifier, context);
      } });`);
    const sidecar = new SidecarProcess({ loader, environment: { PAPERCLIP_TEST_OUTPUT_ROOT: root } });
    children.add(sidecar);
    let id = 0;
    const tools = [{ name: "call_api", description: "Call.", inputSchema: { type: "object", properties: { mode: { type: "string" }, n: { type: "number" } } } }];
    const send = (command: string, params: Record<string, unknown>) => {
      const reqId = ++id;
      sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: reqId, command, params });
      return reqId;
    };
    try {
      sidecar.write(initializeRequest(++id, agent, model));
      const initReply = await sidecar.next(frame => frame.id === 1);
      expect(initReply).toMatchObject({ ok: true });
      const sidecarPid = (initReply.result as { sidecarPid: number }).sidecarPid;

      const openId = send("session.open", {
        agent, model, runtimeDirectory: root, workingDirectory: root,
        normalizedSessionId: "quiet-rebind-session", permissionMode: "approve-reads",
        systemInstructions: "Complete quiet turns.", tools, ...extraOpen,
      });
      expect(await sidecar.next(frame => frame.id === openId)).toMatchObject({ ok: true, result: { sidecarPid } });

      const attach1 = send("run.attach", { runId: "run-1", catalogRevision: 1, tools });
      expect(await sidecar.next(frame => frame.id === attach1)).toMatchObject({ ok: true, result: { runId: "run-1" } });

      const turn1 = send("turn.start", { turnId: "turn-1", message: "First turn." });
      expect(await sidecar.next(frame => frame.id === turn1)).toMatchObject({ ok: true });
      const seenCallIds = new Set<string>();
      for (const expectedInput of [{ mode: "same-across-turns" }, { mode: "per-turn", n: 1 }]) {
        const call = await sidecar.next(frame => frame.eventType === "runtime.tool_called");
        expect(call).toMatchObject({ runId: "run-1", turnId: "turn-1", payload: { input: expectedInput } });
        const callId = (call.payload as { callId: string }).callId;
        seenCallIds.add(callId);
        const resolveId = send("tool.resolve", { callId, turnId: "turn-1", result: { ok: 1 } });
        expect(await sidecar.next(frame => frame.id === resolveId)).toMatchObject({ ok: true });
      }
      expect(await sidecar.next(frame => frame.eventType === "runtime.turn_terminal" && frame.turnId === "turn-1"))
        .toMatchObject({ runId: "run-1", payload: { status: "completed", backgroundTasks: { live: 0 } } });

      const attach2 = send("run.attach", { runId: "run-2", catalogRevision: 2, tools });
      expect(await sidecar.next(frame => frame.id === attach2)).toMatchObject({ ok: true, result: { runId: "run-2", catalogRevision: 2 } });

      const snapId = send("session.snapshot", {});
      expect(await sidecar.next(frame => frame.id === snapId)).toMatchObject({
        ok: true,
        result: { runId: "run-2", turnId: null, backgroundTasks: { live: 0 } },
      });

      const turn2 = send("turn.start", { turnId: "turn-2", message: "Second warm turn." });
      expect(await sidecar.next(frame => frame.id === turn2)).toMatchObject({ ok: true });
      for (const expectedInput of [{ mode: "same-across-turns" }, { mode: "per-turn", n: 2 }]) {
        const call = await sidecar.next(frame => frame.eventType === "runtime.tool_called");
        expect(call).toMatchObject({ runId: "run-2", turnId: "turn-2", payload: { input: expectedInput } });
        const callId = (call.payload as { callId: string }).callId;
        expect(seenCallIds.has(callId)).toBe(false);
        seenCallIds.add(callId);
        const resolveId = send("tool.resolve", { callId, turnId: "turn-2", result: { ok: 2 } });
        expect(await sidecar.next(frame => frame.id === resolveId)).toMatchObject({ ok: true });
      }
      expect(await sidecar.next(frame => frame.eventType === "runtime.turn_terminal" && frame.turnId === "turn-2"))
        .toMatchObject({ runId: "run-2", payload: { status: "completed", backgroundTasks: { live: 0 } } });

      writeFileSync(join(root, "bg.json"), "null");
      const attach3 = send("run.attach", { runId: "run-3", catalogRevision: 3, tools });
      expect(await sidecar.next(frame => frame.id === attach3)).toMatchObject({
        ok: false,
        error: { message: "cannot attach another run after this sidecar started a turn" },
      });
    } finally { await sidecar.close(); children.delete(sidecar); rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  it("recovers after malformed input and reports its qualified Codex profile", async () => {
    const sidecar = startSidecar();
    sidecar.write({
      protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION,
      id: 1,
      command: "initialize",
      params: {},
      unexpected: true,
    });
    await expect(
      sidecar.next((frame) => frame.eventType === "runtime.diagnostic"),
    ).resolves.toMatchObject({
      protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION,
      eventType: "runtime.diagnostic",
      payload: { code: "malformed_frame" },
    });

    sidecar.write(initializeRequest(2, "codex"));

    await expect(
      sidecar.next((frame) => frame.id === 2),
    ).resolves.toMatchObject({
      protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION,
      id: 2,
      ok: true,
      result: {
        profile: {
          agent: "codex",
          qualificationModel: "gpt-5.6-sol",
        },
        capabilities: {
          persistentSessions: true,
          exactModelVerification: true,
          structuredInput: "paperclip.question_set.v1",
        },
      },
    });
    expect(sidecar.stderr()).toContain("malformed_frame");

    sidecar.write(initializeRequest(3, "codex"));
    await expect(
      sidecar.next((frame) => frame.id === 3),
    ).resolves.toMatchObject({
      id: 3,
      ok: false,
      error: { message: "ACPX sidecar is already initialized" },
    });
  });

  it.each([
    ["claude", "claude-sonnet-5"],
    ["pi", "openrouter/deepseek/deepseek-v4-flash-0731"],
  ])(
    "reports the qualified %s profile",
    async (agent, model) => {
      const sidecar = startSidecar();
      sidecar.write(initializeRequest(1, agent, model));

      await expect(
        sidecar.next((frame) => frame.id === 1),
      ).resolves.toMatchObject({
        id: 1,
        ok: true,
        result: { profile: { agent, qualificationModel: model } },
      });
    },
  );

  it("routes assigned MCP through PRP in the actual restricted Claude open dispatcher", async () => {
    const sidecar = startSidecar(), model = "claude-sonnet-5", digest = "a".repeat(64);
    const snapshot = { prompt: { revision: "fixture", text: "Instructions", digest: createHash("sha256").update("Instructions").digest("hex") },
      instructions: { entryPath: "AGENTS.md", bundle: { schema: "paperclip.runtime-asset.v1" as const,
        rootPath: "/unused", digest, manifestDigest: digest, fileCount: 0, totalBytes: 0 } },
      skills: [], mcp: { assignmentSetId: "assigned", digest, bindingId: "assigned-run" } };
    sidecar.write(initializeRequest(1, "claude", model));
    expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
    sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: 2, command: "session.open",
      params: { runtimeDirectory: "/unused", workingDirectory: "/", normalizedSessionId: "assigned-open",
        agent: "claude", model, permissionMode: "deny-all", providerPolicy: { readOnly: true }, systemInstructions: "Instructions",
        runtimeContext: { ...snapshot, aggregateDigest: canonicalNativeRuntimeContextDigest(snapshot) },
        tools: [{ name: "assigned_lookup", inputSchema: { type: "object" } }] } });
    expect(await sidecar.next(frame => frame.id === 2)).toMatchObject({ ok: false,
      error: { message: "ACPX working directory must be a non-root directory" } });
  });

  it.each(["off", "low", "high", "max"])(
    "accepts Pi thinking level %s through the actual session.open dispatcher",
    async (piThinkingLevel) => {
      const sidecar = startSidecar();
      const model = "custom-provider/caller-selected-model";
      sidecar.write(initializeRequest(1, "pi", model));
      expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
      sidecar.write({
        protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: 2, command: "session.open",
        params: { runtimeDirectory: "/unused", workingDirectory: "/unused", normalizedSessionId: "pi-open",
          agent: "pi", model, permissionMode: "deny-all", piThinkingLevel, systemInstructions: "Test instructions", tools: [] },
      });
      // The host's policy gate runs after parsing and before installation or
      // credentials. This proves the real process crosses the open boundary
      // without starting a provider or making a model request.
      expect(await sidecar.next(frame => frame.id === 2)).toMatchObject({
        ok: false, error: { message: "Pi admission requires an explicit task execution policy" },
      });
    },
  );

  it.each([true, false])("admits the current Grok effort/search fields before host checks (search disabled: %s)", async grokDisableWebSearch => {
    const sidecar = startSidecar(), model = "grok-4.7";
    sidecar.write(initializeRequest(1, "grok", model));
    expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true,
      result: { profile: { agent: "grok", commandDigest: resolveQualifiedAcpxProfile("grok", model).commandDigest } } });
    sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: 2, command: "session.open",
      params: { runtimeDirectory: "/unused", workingDirectory: "/", normalizedSessionId: "grok-effort-open",
        agent: "grok", model, permissionMode: "approve-all", grokEffort: "high", grokDisableWebSearch,
        systemInstructions: "Test instructions", tools: [] } });
    // The working-directory gate stops this real process before installation,
    // credentials, or inference. The old pack rejected the new fields instead.
    expect(await sidecar.next(frame => frame.id === 2)).toMatchObject({ ok: false,
      error: { code: "ACPX_ADMISSION_BINDING", message: "ACPX working directory must be a non-root directory" } });
  });

  it.each([
    ["pi", { piThinkingLevel: "medium" }, "Pi thinking level"],
    ["codex", { piThinkingLevel: "low" }, "only supported by Pi"],
    ["pi", { piThinkingLevel: "low", unknownOption: true }, "unsupported field"],
  ])("rejects invalid %s session.open fields before launch", async (agent, fields, message) => {
    const sidecar = startSidecar();
    const model = "caller-selected-model";
    sidecar.write(initializeRequest(1, agent, model));
    expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
    sidecar.write({
      protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: 2, command: "session.open",
      params: { runtimeDirectory: "/unused", workingDirectory: "/unused", normalizedSessionId: "invalid-open",
        agent, model, permissionMode: "deny-all", tools: [], ...fields },
    });
    expect(await sidecar.next(frame => frame.id === 2)).toMatchObject({
      ok: false, error: { message: expect.stringContaining(message) },
    });
  });

  it.each([
    ["cursor", "explicit-cursor-model", "qualified"],
    ["copilot", "explicit-copilot-model", "pending"],
    ["kimi", "explicit-kimi-model", resolveQualifiedAcpxProfile("kimi", "explicit-kimi-model").qualificationStatus === "pending" ? "pending" : "qualified"],
  ] as const)("initializes the declared %s profile with its current admission status", async (agent, model, qualification) => {
    const sidecar = startSidecar();
    const profile = resolveQualifiedAcpxProfile(agent, model);
    sidecar.write(initializeRequest(1, agent, model));
    const frame = await sidecar.next((value) => value.id === 1);
    expect(ACPX_CAPABILITY_PROFILES[agent].qualification).toBe(qualification);
    if (agent === "kimi" && profile.qualificationStatus === "pending") {
      expect(frame).toMatchObject({ id: 1, ok: false,
        error: { message: expect.stringContaining("qualification is pending"), retryable: false } });
      return;
    }
    expect(frame).toMatchObject({ id: 1, ok: true });
    const result = frame.result as Record<string, unknown>;
    expect(result.profile).toEqual(profile);
    expect(result.profile).toMatchObject({ reportedModelId: model });
  });

  it.each([
    ["darwin", "arm64"], ["linux", "x64"],
  ] as const)("binds Kimi startup to its declared %s/%s host and session before provider launch", async (platform, architecture) => {
    const sidecar = startSidecar(), model = "explicit-kimi-model";
    const profile = resolveQualifiedAcpxProfile("kimi", model);
    const request = initializeRequest(1, "kimi", model);
    if (profile.qualificationStatus !== "pending") {
      sidecar.write(request);
      expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true, result: { profile } });
      return;
    }
    const target = `${platform}-${architecture}` as "darwin-arm64" | "linux-x64";
    const candidateAdmission = bindAcpxCandidateAdmission({ schema: "paperclip.acpx-candidate-admission.v1",
      companyId: "company-kimi-candidate", agent: "kimi", model, profileDigest: profile.commandDigest,
      nativeClosureDigest: `sha256:${KIMI_DISTRIBUTION_CLOSURE_SHA256[target]}`,
      platform, architecture, expiresAt: Date.now() + 60_000,
    }, { runId: "run-kimi-candidate", normalizedSessionId: "session-kimi-candidate" });
    sidecar.write({ ...request, params: { ...request.params, candidateAdmission } });
    const frame = await sidecar.next(value => value.id === 1);
    if (process.platform !== platform || process.arch !== architecture) {
      expect(frame).toMatchObject({ ok: false, error: { message: expect.stringContaining("candidate admission"), retryable: false } });
      return;
    }
    expect(frame).toMatchObject({ ok: true, result: { profile } });
    expect((frame.result as Record<string, unknown>).profile).toMatchObject({ reportedModelId: model });
    sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: 2, command: "session.open", params: {
      runtimeDirectory: "/unused", workingDirectory: "/unused", normalizedSessionId: "other-kimi-session", agent: "kimi", model,
      candidateAdmission, permissionMode: "deny-all", permissionModePinned: true, providerPolicy: { readOnly: true }, systemInstructions: "", tools: [],
    } });
    expect(await sidecar.next(value => value.id === 2)).toMatchObject({ ok: false, error: { message: expect.stringContaining("candidate admission") } });
  });

  it("initializes qualified Antigravity without a candidate grant and rejects any injected candidate grant", async () => {
    const sidecar = startSidecar();
    const model = "caller-exact-model";
    const profile = resolveQualifiedAcpxProfile("antigravity", model);
    expect(profile.agentProfileVersion).toBe(3);
    expect(profile.qualificationStatus).toBeUndefined();
    sidecar.write(initializeRequest(1, "antigravity", model));
    expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ id: 1, ok: true, result: { profile } });

    const withGrant = startSidecar();
    const candidateAdmission = { schema: "paperclip.acpx-candidate-admission.v1", companyId: "company-candidate", agent: "antigravity", model,
      profileDigest: profile.commandDigest,
      nativeClosureDigest: `sha256:${ANTIGRAVITY_DISTRIBUTION_PINS["darwin-arm64"].closureSha256}`,
      platform: "darwin", architecture: "arm64", expiresAt: Date.now() + 60_000, runId: "run-candidate", normalizedSessionId: "session-candidate" };
    const request = initializeRequest(1, "antigravity", model);
    withGrant.write({ ...request, params: { ...request.params, candidateAdmission } });
    expect(await withGrant.next(frame => frame.id === 1)).toMatchObject({ id: 1, ok: false,
      error: { message: expect.stringContaining("candidate admission"), retryable: false } });
  });

  // Live /swarm runs failed here: the open parser accepted a provider mode only
  // for Cursor, so an Antigravity swarm session.open never reached the swarm route.
  it.skipIf(!Object.hasOwn(ANTIGRAVITY_DISTRIBUTION_PINS, `${process.platform}-${process.arch}`))(
    "carries a qualified Antigravity swarm session.open to the swarm route and its typed refusal", async () => {
      const model = "gemini-3.8-flash-low", sessionId = "session-swarm";
      const root = realpathSync(mkdtempSync(join(tmpdir(), "acpx-swarm-open-")));
      for (const directory of ["runtime-2", "workspace"]) mkdirSync(join(root, directory), { mode: 0o700 });
      const open = (sidecar: SidecarProcess, id: number, mode: string) => sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id, command: "session.open", params: {
        runtimeDirectory: join(root, `runtime-${id}`), workingDirectory: join(root, "workspace"), normalizedSessionId: sessionId, agent: "antigravity", model, mode,
        permissionMode: "approve-all", permissionModePinned: false, providerPolicy: { readOnly: false }, systemInstructions: "Paperclip instructions", tools: [] } });
      try {
        // A Gemini API key run (no Google sign-in binding): the swarm route itself refuses, typed, with a plain message.
        const sidecar = startSidecar();
        const request = initializeRequest(1, "antigravity", model);
        sidecar.write(request);
        expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
        open(sidecar, 2, "swarm");
        const refused = await sidecar.next(frame => frame.id === 2);
        expect(refused).toMatchObject({ ok: false, error: { code: "ANTIGRAVITY_SWARM_UNAVAILABLE", retryable: false,
          providerFailure: { provider: "antigravity", message: expect.stringMatching(/Gemini API key/) } } });
        expect((refused.error as { providerFailure: unknown }).providerFailure).not.toHaveProperty("providerCode");
        expect(JSON.stringify(refused)).not.toContain("only for Cursor");

        // Only the registered provider modes pass the parser; the refusal names its contract.
        const other = startSidecar();
        other.write(request);
        expect(await other.next(frame => frame.id === 1)).toMatchObject({ ok: true });
        open(other, 2, "plan");
        expect(await other.next(frame => frame.id === 2)).toMatchObject({ ok: false,
          error: { code: "ACPX_SIDECAR_REQUEST_INVALID", message: expect.stringContaining("supports only the swarm provider mode") } });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

  it("refuses a provider mode for an agent without a qualified mode adapter", async () => {
    const sidecar = startSidecar();
    sidecar.write(initializeRequest(1, "codex"));
    expect(await sidecar.next(frame => frame.id === 1)).toMatchObject({ ok: true });
    sidecar.write({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: 2, command: "session.open", params: {
      runtimeDirectory: "/unused", workingDirectory: "/unused", normalizedSessionId: "codex-mode", agent: "codex", model: "gpt-5.6-sol",
      mode: "swarm", permissionMode: "deny-all", tools: [] } });
    expect(await sidecar.next(frame => frame.id === 2)).toMatchObject({ ok: false,
      error: { code: "ACPX_SIDECAR_REQUEST_INVALID", message: expect.stringContaining("does not support configurable native modes") } });
  });

  it("fails closed after an unsupported provider bootstrap", async () => {
    const sidecar = startSidecar();
    sidecar.write(
      initializeRequest(
        1,
        "unknown-provider",
        "openrouter/deepseek/deepseek-v4-flash-0731",
      ),
    );

    await expect(
      sidecar.next((frame) => frame.id === 1),
    ).resolves.toMatchObject({
      id: 1,
      ok: false,
      error: {
        code: "acpx_sidecar_command_failed",
        message: "ACPX agent must be claude, codex, grok, cursor, copilot, kimi, pi, or antigravity",
        retryable: false,
      },
    });

    sidecar.write(initializeRequest(2, "codex"));

    await expect(
      sidecar.next((frame) => frame.id === 2),
    ).resolves.toMatchObject({
      id: 2,
      ok: false,
      error: {
        message: expect.stringContaining(
          "ACPX provider bootstrap failed before initialize",
        ),
        retryable: false,
      },
    });
  });
});


type ToolCallResponseBody = { result: { content: Array<{ text: string }>; isError?: boolean } };

function loadWaitForTool(input: {
  tools: Map<string, unknown>;
  abortedTools?: Map<string, string>;
  emitted: unknown[];
  validate?: typeof validatePrpStructuredRunResult;
  emit?: (eventType: string, payload: unknown) => boolean;
  callIdNamespace?: string | null;
  toolUseAdmission?: ClaudeToolUseAdmission | null;
  activeStalledToolWatchdog?: AcpxStalledToolWatchdog | null;
}): (call: RunnerToolCall) => Promise<unknown> {
  const source = readFileSync(
    fileURLToPath(new URL("./acpx-runtime-sidecar.ts", import.meta.url)),
    "utf8",
  );
  const start = source.indexOf("async function waitForTool");
  const end = source.indexOf("\nasync function waitForPermission", start);
  if (start < 0 || end < 0) throw new Error("waitForTool source not found");
  const functionSource = stripTypeScriptTypes(source.slice(start, end));
  const factory = new Function(
    "boundedIdentity", "tools", "abortedTools", "turnId", "emit", "PRP_COMPLETION_TOOL_NAME",
    "PRP_BLOCK_TOOL_NAME", "validatePrpStructuredRunResult", "boundedSidecarValue", "record", "MAX_PENDING_TOOLS", "stringifyAcpxSidecarFrame",
    "resolveCompletionContinuation", "runId", "normalizingTools", "randomUUID", "callIdNamespace", "toolUseAdmission", "MAX_EVENT_PAYLOAD_BYTES",
    "providerCycles", "assertSemanticInputJsonBounds", "activeStalledToolWatchdog",
    `return (${functionSource});`,
  );
  return factory(
    (value: string) => value,
    input.tools,
    input.abortedTools ?? new Map<string, string>(),
    "test-turn",
    (eventType: string, payload: unknown) => { const accepted = input.emit?.(eventType, payload) ?? true; if (accepted) input.emitted.push(payload); return accepted; },
    "paperclip_finish",
    "paperclip_block",
    input.validate ?? ((argumentsValue: unknown) => ({
      ok: true,
      result: argumentsValue,
    })),
    (value: unknown) => value,
    (value: unknown) => value,
    512,
    stringifyAcpxSidecarFrame,
    resolveCompletionContinuation,
    "test-run",
    new Set<string>(),
    randomUUID,
    input.callIdNamespace ?? null,
    input.toolUseAdmission ?? null,
    256 * 1024,
    null,
    assertSemanticInputJsonBounds,
    input.activeStalledToolWatchdog ?? null,
  );
}

/** Actual producer and encoder, with only the destination stream replaced. */
function loadActualSidecarWriter(mode: "normal" | "backpressure" | "throws" = "normal"): {
  emit: (eventType: string, payload: unknown) => boolean; sequence: () => number; writes: string[]; errors: string[];
  bufferedBytes: (bytes: number) => void; shutdownReasons: string[];
} {
  const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
  const emitStart = source.indexOf("function emit("), emitEnd = source.indexOf("\nfunction diagnostic", emitStart);
  const writeStart = source.indexOf("function writeFrame("), writeEnd = source.indexOf("\nfunction requireHost", writeStart);
  if (emitStart < 0 || emitEnd < 0 || writeStart < 0 || writeEnd < 0) throw new Error("Actual sidecar writer source not found");
  const writes: string[] = [], errors: string[] = [], shutdownReasons: string[] = [];
  const process = { stdout: { writableLength: 0, write: (line: string) => { if (mode === "throws") throw new Error("fixture write failed"); writes.push(line); return mode !== "backpressure"; } },
    stderr: { write: (line: string) => { errors.push(line); return true; } } };
  const writer = new Function("process", "stringifyAcpxSidecarFrame", "ACPX_SIDECAR_PROTOCOL_VERSION", "ACPX_SIDECAR_MAX_FRAME_BYTES", "requestShutdown", `
    let sequence=0, outputFailed=false; const runId="test-run", turnId="test-turn", MAX_BUFFERED_OUTPUT_BYTES=4*ACPX_SIDECAR_MAX_FRAME_BYTES;
    ${stripTypeScriptTypes(source.slice(emitStart, emitEnd))}
    ${stripTypeScriptTypes(source.slice(writeStart, writeEnd))}
    return { emit, sequence: () => sequence };
  `)(process, stringifyAcpxSidecarFrame, ACPX_SIDECAR_PROTOCOL_VERSION, ACPX_SIDECAR_MAX_FRAME_BYTES, (reason: string) => shutdownReasons.push(reason));
  return { ...writer, writes, errors, bufferedBytes: bytes => { process.stdout.writableLength = bytes; }, shutdownReasons };
}

/** Actual parsed command dispatcher; only the owned pending map/turn are supplied. */
function loadActualToolCommands(
  tools: Map<string, unknown>,
  abortedTools = new Map<string, string>(),
  activeStalledToolWatchdog: AcpxStalledToolWatchdog | null = null,
): {
  resolve: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  setTurn: (turnId: string | null) => void;
} {
  const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function dispatch("), end = source.indexOf("\nasync function pumpTurn(", start);
  const safeStart = source.indexOf("function safeText("), safeEnd = source.indexOf("\nfunction safeMessage(", safeStart);
  if (start < 0 || end < 0 || safeStart < 0 || safeEnd < 0) throw new Error("Actual sidecar command dispatcher not found");
  const dispatcher = new Function("tools", "abortedTools", "activeStalledToolWatchdog", "boundedIdentity", "record", "text", "parseAcpxSidecarRequest", "ACPX_SIDECAR_PROTOCOL_VERSION", "redactObservabilityDiagnostic", `
    let turnId="test-turn", requestId=0;
    ${stripTypeScriptTypes(source.slice(safeStart, safeEnd))}
    ${stripTypeScriptTypes(source.slice(start, end))}
    return {
      resolve: params => dispatch(parseAcpxSidecarRequest({ protocolVersion: ACPX_SIDECAR_PROTOCOL_VERSION, id: ++requestId, command: "tool.resolve", params })),
      setTurn: value => { turnId=value; }
    };
  `)(tools, abortedTools, activeStalledToolWatchdog, boundedIdentity, record, text, parseAcpxSidecarRequest, ACPX_SIDECAR_PROTOCOL_VERSION, redactObservabilityDiagnostic);
  return dispatcher;
}

/** Actual publishWorkflow helper; only sidecar turn/host state and emit are supplied. */
function loadActualPublishWorkflow(input: {
  emitted: Array<{ eventType: string; payload: unknown; turnId: string | null }>;
  emit?: (eventType: string, payload: unknown, turnId: string | null) => boolean;
  activeStalledToolWatchdog?: AcpxStalledToolWatchdog | null;
}): {
  publish: (activeHost: object, event: unknown) => void;
  host: object;
  setState: (patch: {
    turnId?: string | null;
    runId?: string | null;
    closing?: boolean;
    providerTurnArmed?: boolean;
    providerTurnOffer?: unknown;
  }) => void;
} {
  const source = readFileSync(new URL("./acpx-runtime-sidecar.ts", import.meta.url), "utf8");
  const start = source.indexOf("function publishWorkflow(");
  const end = source.indexOf("\nfunction providerTurnsLost(", start);
  if (start < 0 || end < 0) throw new Error("publishWorkflow source not found");
  const activeHost = {};
  const runner = new Function(
    "validateAcpxRichEvent",
    "emit",
    "activeStalledToolWatchdog",
    "activeHost",
    `
      let host = activeHost, runId = "test-run", closing = false, turnId = "test-turn", providerTurnArmed = false, providerTurnOffer = null;
      ${stripTypeScriptTypes(source.slice(start, end))}
      return {
        publish: (candidateHost, event) => publishWorkflow(candidateHost, event),
        setState: (patch) => {
          if ("turnId" in patch) turnId = patch.turnId;
          if ("runId" in patch) runId = patch.runId;
          if ("closing" in patch) closing = patch.closing;
          if ("providerTurnArmed" in patch) providerTurnArmed = patch.providerTurnArmed;
          if ("providerTurnOffer" in patch) providerTurnOffer = patch.providerTurnOffer;
        },
      };
    `,
  )(
    validateAcpxRichEvent,
    (eventType: string, payload: unknown, eventTurnId: string | null) => {
      const accepted = input.emit?.(eventType, payload, eventTurnId) ?? true;
      if (accepted) input.emitted.push({ eventType, payload, turnId: eventTurnId });
      return accepted;
    },
    input.activeStalledToolWatchdog ?? null,
    activeHost,
  );
  return { ...runner, host: activeHost };
}

describe("ACPX stalled-tool watchdog progress from sidecar tool calls", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets the stalled-tool silence window on active Paperclip MCP tool calls and resolutions, while still tripping on genuine silence", async () => {
    vi.useFakeTimers();
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });
    const tools = new Map<string, unknown>();
    const emitted: unknown[] = [];
    const waitForTool = loadWaitForTool({
      tools,
      emitted,
      activeStalledToolWatchdog: watchdog,
    });
    const commands = loadActualToolCommands(tools, new Map<string, string>(), watchdog);

    // Parent ACP tool (e.g. run_workflow) starts and stays pending without intermediate ACP updates.
    watchdog.observe({ type: "tool_call", toolCallId: "call_workflow", kind: "other", status: "in_progress" });
    vi.advanceTimersByTime(40_000);

    // A child workflow step invokes a Paperclip MCP tool through the sidecar bridge.
    const toolPromise = waitForTool({
      tool: "query_records",
      callId: "ms.child:1",
      arguments: { database: "marketing/tweets" },
      signal: new AbortController().signal,
    });
    expect(emitted).toHaveLength(1);

    // 75s after run_workflow started (35s after MCP tool started): still active, must not trip.
    vi.advanceTimersByTime(35_000);
    expect(trips).toEqual([]);
    expect(watchdog.tripped).toBeNull();

    // Resolving the MCP tool call also records turn progress.
    await expect(commands.resolve({ turnId: "test-turn", callId: "ms.child:1", result: { records: [] } }))
      .resolves.toEqual({ resolved: true });
    await expect(toolPromise).resolves.toEqual({ records: [] });

    // 45s after tool.resolve (80s after tool start, 120s after run_workflow start): still not tripped.
    vi.advanceTimersByTime(45_000);
    expect(trips).toEqual([]);
    expect(watchdog.tripped).toBeNull();

    // Genuine silence for the remaining 15s (60s since tool.resolve): now trips as acpx_stalled_tool.
    vi.advanceTimersByTime(15_000);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      code: ACPX_STALLED_TOOL_ERROR_CODE,
      toolKind: "other",
    });
    watchdog.dispose();
  });

  it("does not reset the stalled-tool watchdog when tool.resolve is stale or waitForTool is rejected", async () => {
    vi.useFakeTimers();
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });
    const tools = new Map<string, unknown>();
    const waitForTool = loadWaitForTool({
      tools,
      emitted: [],
      emit: () => false,
      activeStalledToolWatchdog: watchdog,
    });
    const commands = loadActualToolCommands(tools, new Map<string, string>(), watchdog);

    watchdog.observe({ type: "tool_call", toolCallId: "call_workflow", kind: "other", status: "in_progress" });
    vi.advanceTimersByTime(40_000);

    // Rejected tool call (frame limit) and stale tool.resolve must not extend the deadline.
    await expect(waitForTool({
      tool: "query_records",
      callId: "ms.child:rejected",
      arguments: { database: "marketing/tweets" },
      signal: new AbortController().signal,
    })).rejects.toThrow("sidecar frame limit");
    await expect(commands.resolve({ turnId: "other-turn", callId: "missing", result: { ok: true } }))
      .rejects.toThrow("tool call is stale or unknown");

    vi.advanceTimersByTime(20_000);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      code: ACPX_STALLED_TOOL_ERROR_CODE,
      toolKind: "other",
    });
    watchdog.dispose();
  });

  it("extends the stalled-tool deadline for accepted semantic tool calls but not rejected ones", async () => {
    vi.useFakeTimers();
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });
    let acceptEmit = false;
    const tools = new Map<string, unknown>();
    const emitted: unknown[] = [];
    const waitForTool = loadWaitForTool({
      tools,
      emitted,
      emit: () => acceptEmit,
      activeStalledToolWatchdog: watchdog,
    });

    watchdog.observe({ type: "tool_call", toolCallId: "call_workflow", kind: "other", status: "in_progress" });
    vi.advanceTimersByTime(40_000);

    // Rejected semantic completion (frame limit) must not extend the deadline.
    await expect(waitForTool({
      tool: "paperclip_finish",
      callId: "ms.semantic:rejected",
      arguments: { reportedWorkDisposition: "done", summary: "finished" },
      signal: new AbortController().signal,
    })).rejects.toThrow("ACPX semantic tool call exceeds the sidecar frame limit");
    expect(emitted).toHaveLength(0);

    // Accepted semantic completion extends the deadline.
    acceptEmit = true;
    const semanticAbort = new AbortController();
    const semanticPromise = waitForTool({
      tool: "paperclip_finish",
      callId: "ms.semantic:accepted",
      arguments: { reportedWorkDisposition: "done", summary: "finished" },
      signal: semanticAbort.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(emitted).toHaveLength(1);

    // 45s after accepted semantic call (85s after workflow start): still active.
    vi.advanceTimersByTime(45_000);
    expect(trips).toEqual([]);
    expect(watchdog.tripped).toBeNull();

    // Remaining 15s of genuine silence trips the watchdog.
    vi.advanceTimersByTime(15_000);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      code: ACPX_STALLED_TOOL_ERROR_CODE,
      toolKind: "other",
    });

    semanticAbort.abort();
    await expect(semanticPromise).rejects.toThrow("ACPX tool call was cancelled");
    watchdog.dispose();
  });

  it("extends the stalled-tool deadline for accepted in-turn publishWorkflow events, ignores idle or rejected events, and trips on subsequent silence", () => {
    vi.useFakeTimers();
    const trips: AcpxStalledToolTrip[] = [];
    const watchdog = createAcpxStalledToolWatchdog({
      timeoutMs: 60_000,
      onStall: (trip) => trips.push(trip),
    });
    let acceptEmit = true;
    const emitted: Array<{ eventType: string; payload: unknown; turnId: string | null }> = [];
    const workflow = loadActualPublishWorkflow({
      emitted,
      emit: () => acceptEmit,
      activeStalledToolWatchdog: watchdog,
    });
    const validWorkflowEvent = {
      eventType: "provider.notice.recorded",
      itemId: "workflow.step.1",
      payload: {
        schema: "paperclip.provider.notice.v1",
        noticeId: "workflow.step.1",
        severity: "info",
        category: "workflow_progress",
        scope: "turn",
        recoverable: true,
        userActionable: false,
        summary: "Workflow child step running",
      },
    };

    watchdog.observe({ type: "tool_call", toolCallId: "call_workflow", kind: "other", status: "in_progress" });
    vi.advanceTimersByTime(40_000);

    // Accepted in-turn workflow event extends the silence deadline.
    workflow.publish(workflow.host, validWorkflowEvent);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ eventType: "runtime.rich_event", turnId: "test-turn" });

    // 40s after the accepted event (80s since tool start): still within the extended 60s window.
    vi.advanceTimersByTime(40_000);
    expect(trips).toEqual([]);
    expect(watchdog.tripped).toBeNull();

    // Rejected emit, invalid event, wrong host, and idle (between-turn) events must NOT extend the deadline.
    acceptEmit = false;
    workflow.publish(workflow.host, validWorkflowEvent);
    acceptEmit = true;
    workflow.publish(workflow.host, { eventType: "harness.diagnostic", itemId: "bad", payload: {} });
    workflow.publish({}, validWorkflowEvent);
    workflow.setState({ turnId: null, providerTurnArmed: true });
    workflow.publish(workflow.host, validWorkflowEvent);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({ eventType: "runtime.rich_event", turnId: null });

    // Remaining 20s from the last accepted in-turn event (60s total since that event): now trips.
    vi.advanceTimersByTime(20_000);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      code: ACPX_STALLED_TOOL_ERROR_CODE,
      toolKind: "other",
    });
    watchdog.dispose();
  });
});
