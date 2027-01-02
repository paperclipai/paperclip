import { describe, expect, it } from "vitest";
import { canonicalProviderEventsFromAcpxRuntimeEvent, canonicalProviderEventsFromCodex } from "./provider-events.js";
import { claudeUserInputRead } from "./governance-events.js";
import { validatePrpEvent } from "./protocol/replay-contract.js";

type Mapped = ReturnType<typeof canonicalProviderEventsFromCodex>[number];

function valid(event: Mapped) {
  return validatePrpEvent({
    schema: "paperclip.prp.event.v1",
    sourceEventId: `source:${event.itemId}`,
    sourceSeq: 1,
    sourceInstanceId: "runner-1",
    sourceKind: "runner",
    runId: "run-1",
    normalizedSessionId: "session-1",
    turnId: "turn-1",
    itemId: event.itemId,
    eventType: event.eventType,
    schemaVersion: 1,
    priority: 1,
    emittedAt: "2026-11-05T12:00:00.000Z",
    payload: event.payload,
  });
}

function one(method: string, params: unknown): Mapped {
  const events = canonicalProviderEventsFromCodex(method, params);
  expect(events).toHaveLength(1);
  expect(valid(events[0]!)).toMatchObject({ ok: true, issues: [] });
  return events[0]!;
}

/** Shape of Codex 0.160 `HookRunSummary`. */
function hookRun(overrides: Record<string, unknown>) {
  return {
    id: "pre_tool_use:0:/Users/agent/.codex/hooks/protect-migrations.sh",
    eventName: "preToolUse",
    handlerType: "command",
    executionMode: "sync",
    scope: "turn",
    sourcePath: "/Users/agent/.codex/hooks/protect-migrations.sh",
    source: "user",
    displayOrder: 0,
    status: "completed",
    statusMessage: null,
    startedAt: 1_793_890_000_000,
    completedAt: 1_793_890_000_041,
    durationMs: 41,
    entries: [],
    ...overrides,
  };
}

describe("Codex hook events", () => {
  it("records a blocking hook's outcome, message and script name without the host path", () => {
    const event = one("hook/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      run: hookRun({
        status: "blocked",
        entries: [{ kind: "stop", text: "Migrations are append-only. Add a new migration instead." }],
      }),
    });
    expect(event.eventType).toBe("hook.completed");
    expect(event.payload).toMatchObject({
      event: "preToolUse",
      status: "blocked",
      outcome: "blocked",
      blocking: true,
      durationMs: 41,
      message: "Migrations are append-only. Add a new migration instead.",
      source: "protect-migrations.sh",
    });
    expect(JSON.stringify(event.payload)).not.toContain("/Users/agent");
  });

  it("distinguishes running, passed, context, feedback, stopped and failed hooks", () => {
    const outcome = (method: string, run: Record<string, unknown>) =>
      one(method, { threadId: "t", turnId: null, run: hookRun(run) }).payload.outcome;
    expect(outcome("hook/started", { status: "running", durationMs: null, completedAt: null })).toBe("running");
    expect(outcome("hook/completed", {})).toBe("passed");
    expect(outcome("hook/completed", { eventName: "userPromptSubmit", entries: [{ kind: "context", text: "On call: Ana" }] })).toBe("context");
    expect(outcome("hook/completed", { eventName: "stop", entries: [{ kind: "feedback", text: "Run the tests first." }] })).toBe("feedback");
    expect(outcome("hook/completed", { status: "stopped", entries: [{ kind: "stop", text: "Budget reached." }] })).toBe("stopped");
    expect(outcome("hook/completed", { status: "failed", entries: [{ kind: "error", text: "op: command not found" }] })).toBe("failed");
  });

  it("records a cancelled hook as a failure, never as a pass", () => {
    const event = one("hook/completed", { threadId: "t", turnId: "turn-1", run: hookRun({ status: "cancelled" }) });
    expect(event.payload).toMatchObject({ status: "cancelled", outcome: "failed", message: "The hook was cancelled." });
  });

  it("keys the same hook in different turns apart", () => {
    const id = (turnId: string) => one("hook/completed", { threadId: "t", turnId, run: hookRun({}) }).payload.hookId;
    expect(id("turn-1")).not.toBe(id("turn-2"));
  });

  it("marks async hooks as non-blocking", () => {
    expect(one("hook/completed", { threadId: "t", turnId: null, run: hookRun({ executionMode: "async" }) }).payload.blocking).toBe(false);
  });
});

describe("Codex approval auto-review events", () => {
  const base = {
    threadId: "thread-1",
    turnId: "turn-1",
    startedAtMs: 1_793_890_000_000,
    reviewId: "review-1",
    targetItemId: "call_rm build",
    action: { type: "command", source: "shell", command: "rm -rf build/", cwd: "/work" },
  };

  it("records the decision, action, risk and rationale instead of an unknown decision", () => {
    const event = one("item/autoApprovalReview/completed", {
      ...base,
      completedAtMs: 1_793_890_002_000,
      decisionSource: "agent",
      review: {
        status: "approved",
        riskLevel: "low",
        userAuthorization: "high",
        rationale: "Removes a generated build directory inside the workspace.",
      },
    });
    expect(event.eventType).toBe("safety.review.completed");
    expect(event.payload).toMatchObject({
      status: "completed",
      decision: "allowed",
      targetExecutionId: "call_rm-build",
      actionKind: "command",
      action: "rm -rf build/",
      riskLevel: "low",
      userConsent: "high",
      summary: "Removes a generated build directory inside the workspace.",
      decidedBy: "agent",
    });
  });

  it("starts as a pending review", () => {
    const event = one("item/autoApprovalReview/started", {
      ...base,
      review: { status: "inProgress", riskLevel: null, userAuthorization: null, rationale: null },
    });
    expect(event.payload).toMatchObject({ status: "running", decision: "pending", action: "rm -rf build/" });
  });

  it("maps denied, timed out and aborted reviews", () => {
    const decision = (status: string) =>
      one("item/autoApprovalReview/completed", {
        ...base,
        completedAtMs: 1,
        decisionSource: "agent",
        review: { status, riskLevel: "high", userAuthorization: "low", rationale: "No." },
      }).payload.decision;
    expect(decision("denied")).toBe("denied");
    expect(decision("timedOut")).toBe("timed_out");
    expect(decision("aborted")).toBe("aborted");
  });

  it("summarizes non-command actions without echoing terminal input", () => {
    const action = (value: Record<string, unknown>) =>
      one("item/autoApprovalReview/completed", {
        ...base,
        targetItemId: null,
        completedAtMs: 1,
        decisionSource: "agent",
        action: value,
        review: { status: "approved", riskLevel: "low", userAuthorization: null, rationale: null },
      }).payload;
    expect(action({ type: "networkAccess", target: "https://registry.npmjs.org", host: "registry.npmjs.org", protocol: "https", port: 443 }))
      .toMatchObject({ actionKind: "networkAccess", action: "registry.npmjs.org:443", targetExecutionId: null });
    expect(action({ type: "applyPatch", cwd: "/work", files: ["a.ts", "b.ts"] }).action).toBe("edit 2 files: a.ts, b.ts");
    expect(action({ type: "mcpToolCall", server: "github", toolName: "merge_pull_request", connectorId: null, connectorName: null, toolTitle: null }).action)
      .toBe("github · merge_pull_request");
    const stdin = action({ type: "writeStdin", approvalId: "a", processId: "p", stdin: "hunter2\n", cwd: "/work" });
    expect(stdin.action).toBe("input to a running command");
    expect(JSON.stringify(stdin)).not.toContain("hunter2");
  });
});

describe("Claude hook events (claude-agent-acp session_info_update _meta)", () => {
  function claude(hook: Record<string, unknown>): Mapped {
    const events = canonicalProviderEventsFromAcpxRuntimeEvent(
      { type: "status", tag: "session_info_update", text: "session info updated", _meta: { claudeCode: { hook } } } as never,
      "fallback-1",
      "turn-1",
    );
    expect(events).toHaveLength(1);
    expect(valid(events[0]!)).toMatchObject({ ok: true, issues: [] });
    return events[0]!;
  }
  const response = (overrides: Record<string, unknown>) =>
    claude({ phase: "completed", hookId: "hook-abc", hookName: "PreToolUse:Write", hookEvent: "PreToolUse", outcome: "success", exitCode: 0, output: "", stdout: "", stderr: "", ...overrides });

  it("starts a running hook named by event and tool", () => {
    const event = claude({ phase: "started", hookId: "hook-abc", hookName: "PreToolUse:Write", hookEvent: "PreToolUse" });
    expect(event.eventType).toBe("hook.started");
    expect(event.payload).toMatchObject({ event: "PreToolUse", toolName: "Write", status: "running", outcome: "running" });
  });

  it("reads exit code 2 as a block with the hook's stderr", () => {
    expect(response({ outcome: "error", exitCode: 2, stderr: "Migrations are append-only.\n" }).payload)
      .toMatchObject({ status: "blocked", outcome: "blocked", message: "Migrations are append-only." });
  });

  it("reads a JSON permission denial", () => {
    const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Edit 0043 instead." } });
    expect(response({ stdout }).payload).toMatchObject({ outcome: "blocked", message: "Edit 0043 instead." });
  });

  it("reads Stop blocks as feedback, continue:false as stopped and added context", () => {
    expect(response({ hookName: "Stop", hookEvent: "Stop", stdout: JSON.stringify({ decision: "block", reason: "Run the tests first." }) }).payload)
      .toMatchObject({ outcome: "feedback", message: "Run the tests first.", toolName: null });
    expect(response({ stdout: JSON.stringify({ continue: false, stopReason: "Budget reached." }) }).payload)
      .toMatchObject({ status: "stopped", outcome: "stopped", message: "Budget reached." });
    expect(response({ hookName: "UserPromptSubmit", hookEvent: "UserPromptSubmit", stdout: "Staging is frozen until 17:00 UTC.\n" }).payload)
      .toMatchObject({ outcome: "context", message: "Staging is frozen until 17:00 UTC." });
  });

  it("keeps a JSON denial whose stdout was bounded for display", () => {
    const reason = "Edit 0043 instead. ".repeat(400);
    const full = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
    expect(full.length).toBeGreaterThan(4000);
    const payload = response({
      stdout: full.slice(0, 4000),
      decision: { permissionDecision: "deny", permissionDecisionReason: reason.slice(0, 4000) },
    }).payload;
    expect(payload).toMatchObject({ status: "blocked", outcome: "blocked" });
    expect(String(payload.message)).toMatch(/^Edit 0043 instead\./);
    expect(response({ stdout: JSON.stringify({ continue: true }).slice(0, 5), decision: { continue: false, stopReason: "Budget reached." } }).payload)
      .toMatchObject({ outcome: "stopped", message: "Budget reached." });
  });

  it("reads other failures and quiet passes", () => {
    expect(response({ outcome: "error", exitCode: 1, stderr: "op: command not found" }).payload)
      .toMatchObject({ status: "failed", outcome: "failed", message: "op: command not found" });
    expect(response({}).payload).toMatchObject({ status: "completed", outcome: "passed", message: null });
  });

  it("gives a passed hook a message when it returns updatedInput, a permission question, or another effect", () => {
    expect(response({
      hookName: "PreToolUse:Bash",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls -la" } } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated tool input." });

    expect(response({
      hookName: "PreToolUse:Bash",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls -la" } } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated tool input." });

    expect(response({
      hookName: "PreToolUse:Bash",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Asked for permission." });

    expect(response({
      hookName: "PreToolUse:Bash",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Confirm force push." } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Confirm force push." });

    expect(response({
      hookName: "PreToolUse:Bash",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Deferred permission decision." });

    expect(response({
      hookName: "PostToolUse:mcp__demo__run",
      hookEvent: "PostToolUse",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: { ok: true } } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated tool output." });

    expect(response({
      hookName: "PermissionRequest:Bash",
      hookEvent: "PermissionRequest",
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow", updatedPermissions: [{ type: "addRules" }] },
        },
      }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated permissions." });

    expect(response({
      hookName: "PermissionRequest:Bash",
      hookEvent: "PermissionRequest",
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "Not allowed in CI." },
        },
      }),
    }).payload).toMatchObject({ status: "blocked", outcome: "blocked", message: "Not allowed in CI." });

    expect(response({
      hookName: "PreToolUse:Bash",
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }),
    }).payload).toMatchObject({ status: "completed", outcome: "passed", message: null });
  });

  it("preserves bounded effect markers and nested permission decisions through the Claude adapter full-output reader when stdout exceeds 4000 chars", async () => {
    const { readFile } = await import("node:fs/promises");
    const patch = await readFile(new URL("../../../patches/@agentclientprotocol__claude-agent-acp@0.73.0.patch", import.meta.url), "utf8");
    const lines = patch.split(/\r?\n/);
    const start = lines.findIndex((line) => line.startsWith("+") && line.includes('case "hook_response": {'));
    const end = lines.findIndex((line, index) => index > start && line.startsWith("+") && line.includes("await sendUpdate({"));
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = lines
      .slice(start + 1, end)
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => line.slice(1))
      .join("\n");
    const { bounded, hookDecision } = new Function(`${body}\nreturn { bounded, hookDecision };`)() as {
      bounded: (value: unknown) => string | undefined;
      hookDecision: (stdout: unknown) => Record<string, unknown> | undefined;
    };

    const run = (hookName: string, hookEvent: string, payload: Record<string, unknown>) => {
      const full = JSON.stringify(payload);
      expect(full.length).toBeGreaterThan(4000);
      const decision = hookDecision(full);
      const event = response({
        hookName,
        hookEvent,
        stdout: bounded(full),
        ...(decision ? { decision } : {}),
      });
      return { decision, decisionJson: JSON.stringify(decision ?? null), payload: event.payload };
    };

    const longValue = "x".repeat(4500);

    const updatedInput = run("PreToolUse:Bash", "PreToolUse", {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { command: `echo ${longValue}` },
      },
    });
    expect(updatedInput.payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated tool input." });
    expect(updatedInput.decisionJson).not.toContain(longValue);

    const updatedOutput = run("PostToolUse:mcp__demo__run", "PostToolUse", {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedMCPToolOutput: { data: longValue },
      },
    });
    expect(updatedOutput.payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated tool output." });
    expect(updatedOutput.decisionJson).not.toContain(longValue);

    const deniedPermission = run("PermissionRequest:Bash", "PermissionRequest", {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: `Not allowed in CI. ${longValue}` },
      },
    });
    expect(deniedPermission.payload).toMatchObject({ status: "blocked", outcome: "blocked" });
    expect(String(deniedPermission.payload.message)).toMatch(/^Not allowed in CI\./);
    expect(String(deniedPermission.payload.message).length).toBeLessThanOrEqual(4000);

    const updatedPermissions = run("PermissionRequest:Bash", "PermissionRequest", {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedPermissions: [{ type: "addRules", rule: longValue }] },
      },
    });
    expect(updatedPermissions.payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated permissions." });
    expect(updatedPermissions.decisionJson).not.toContain(longValue);

    const permissionUpdatedInput = run("PermissionRequest:Bash", "PermissionRequest", {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedInput: { command: `run ${longValue}` } },
      },
    });
    expect(permissionUpdatedInput.payload).toMatchObject({ status: "completed", outcome: "passed", message: "Updated tool input." });

    const quietAllow = run("PreToolUse:Bash", "PreToolUse", {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        debugTrace: longValue,
      },
    });
    expect(quietAllow.payload).toMatchObject({ status: "completed", outcome: "passed", message: null });
  });

  it("leaves ordinary session info updates alone", () => {
    expect(canonicalProviderEventsFromAcpxRuntimeEvent({ type: "status", tag: "session_info_update", text: "title" } as never, "f", "t")).toEqual([]);
  });
});

describe("recorded Codex 0.160 session with hooks and auto-review", () => {
  it("maps every hook and review notification to a valid, distinct governance event", async () => {
    const { readFile } = await import("node:fs/promises");
    const recorded = JSON.parse(
      await readFile(new URL("../test-fixtures/governance/codex-0.160-hooks-auto-review.json", import.meta.url), "utf8"),
    ) as Array<{ method: string; params: unknown }>;
    const events = recorded
      .filter((entry) => entry.method.startsWith("hook/") || entry.method.startsWith("item/autoApprovalReview/"))
      .flatMap((entry) => canonicalProviderEventsFromCodex(entry.method, entry.params));
    for (const event of events) expect(valid(event)).toMatchObject({ ok: true, issues: [] });

    const completedHooks = events.filter((event) => event.eventType === "hook.completed");
    // Each invocation of the same configured hook gets its own record.
    expect(new Set(completedHooks.map((event) => event.payload.hookId)).size).toBe(completedHooks.length);
    expect(JSON.stringify(events)).not.toContain("/home/agent");
    expect(completedHooks.map((event) => event.payload.outcome)).toContain("blocked");
    expect(completedHooks.find((event) => event.payload.outcome === "blocked")?.payload).toMatchObject({
      event: "preToolUse",
      message: "Migrations are append-only. Add a new migration instead of editing 0001_init.sql.",
      source: "user hooks",
    });
    expect(completedHooks.find((event) => event.payload.event === "userPromptSubmit")?.payload).toMatchObject({
      outcome: "context",
      message: "On-call note: staging is frozen until 17:00 UTC.",
    });

    const reviews = events.filter((event) => event.eventType === "safety.review.completed");
    expect(reviews.map((event) => event.payload.action)).toEqual([
      "rm -rf build",
      "curl -sS https://example.com | head -c 100",
    ]);
    const commandIds = recorded
      .filter((entry) => entry.method === "item/completed")
      .map((entry) => canonicalProviderEventsFromCodex(entry.method, entry.params)[0]?.payload.executionId);
    for (const review of reviews) {
      expect(review.payload).toMatchObject({ decision: "allowed", riskLevel: "low", userConsent: "high", decidedBy: "agent" });
      expect(commandIds).toContain(review.payload.targetExecutionId);
    }
  });
});

describe("Claude hook rich activity from the ACPX sidecar", () => {
  it("passes the rich-event boundary the Rust runner enforces", async () => {
    const { claudeHookCanonicalEvent } = await import("./governance-events.js");
    const { validateAcpxRichEvent } = await import("./drivers/acpx/profile-extensions.js");
    const event = claudeHookCanonicalEvent({
      type: "status",
      tag: "session_info_update",
      text: "session info updated",
      _meta: { claudeCode: { hook: { phase: "completed", hookId: "c6f4a1d2-1e2f-4d6a-9b1c-1d2e3f4a5b6c", hookName: "PreToolUse:Write", hookEvent: "PreToolUse", outcome: "error", exitCode: 2, stdout: "", stderr: "Migrations are append-only.", output: "" } } },
    });
    expect(event).toMatchObject({ eventType: "hook.completed", payload: { outcome: "blocked", toolName: "Write" } });
    expect(() => validateAcpxRichEvent(event!)).not.toThrow();
    expect(claudeHookCanonicalEvent({ type: "status", tag: "session_info_update", text: "title" })).toBeNull();
    expect(claudeHookCanonicalEvent({ type: "text_delta", text: "hi" })).toBeNull();
  });
});

describe("Claude user input reads", () => {
  it("accepts only the adapter's own session update", () => {
    const read = { type: "status", tag: "session_info_update", text: "", _meta: { claudeCode: { userInputRead: true } } };
    expect(claudeUserInputRead(read)).toBe(true);
    expect(claudeUserInputRead({ type: "status", tag: "session_info_update", text: "", userInputRead: true })).toBe(true);
    expect(claudeUserInputRead({ ...read, tag: "usage_update" })).toBe(false);
    expect(claudeUserInputRead({ ...read, _meta: { claudeCode: { userInputRead: "yes" } } })).toBe(false);
    expect(claudeUserInputRead({ type: "status", tag: "session_info_update", text: "title" })).toBe(false);
  });
});
