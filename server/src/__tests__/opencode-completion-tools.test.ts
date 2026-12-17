import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openCodeProxyOffersCompletionTools } from "../../../packages/paperclip-runner/src/cli/opencode-proxy-input.js";
import { FakeCodexTransport, WORKSPACE } from "../../../packages/paperclip-runner/src/drivers/codex/codex-app-server-driver.test-support.js";
import { canonicalNativeRuntimeContextDigest, createNativeSessionBackend, parseNativeExecutionInput } from "../vendor/paperclip-runner/index.js";
import { NativeChatAttachmentReadScope } from "../services/native-runtime/chat-attachment-read.js";
import { CURRENT_WAKE_COMMENTS_BINDING_SCHEMA } from "../services/native-runtime/current-wake-comments.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";

// The OpenCode helper offers paperclip_finish and paperclip_block only when the
// Runner's catalog names them. Without both, no OpenCode run could finish, so
// this checks the catalog the server really sends, not a hand-written list.
describe("OpenCode completion tools in the server's catalog", () => {
  const binding = { companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId: randomUUID() };
  const db = {} as Db; // Declaring tools reads no rows.
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "opencode-completion-tools-"));
    writeFileSync(join(root, "AGENTS.md"), "Finish the fixture.\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function runtimeContext() {
    const context = nativeRuntimeContextFixture();
    context.instructions.bundle.rootPath = root;
    context.aggregateDigest = canonicalNativeRuntimeContextDigest(context);
    return context;
  }

  function authority(kind: "task" | "chat") {
    return new PaperclipRunnerToolAuthority(db, kind === "task" ? binding : {
      ...binding,
      currentWakeComments: { schema: CURRENT_WAKE_COMMENTS_BINDING_SCHEMA, ...binding, provider: "github",
        commentIds: [randomUUID()], attachmentOmissions: [], bindingDigest: "binding-digest" },
      chatAttachmentReadScope: new NativeChatAttachmentReadScope({ db, binding, workspaceRoot: "/workspace",
        executionTargetKind: "local" }),
    });
  }

  function open(kind: "task" | "chat") {
    const transport = new FakeCodexTransport("thread-1", "provider-session-1", { kind: "opencode" });
    const dynamicTools = authority(kind).definitions();
    const backend = createNativeSessionBackend(parseNativeExecutionInput({
      schema: "paperclip.native-execution-input.v5", executionMode: "default", planningContext: null,
      runtimeContext: runtimeContext(), binding: { ...binding, executionWorkspaceId: randomUUID() },
      provider: { kind: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash", permissionMode: "allow" },
      task: { identifier: "FIX-1", title: "Fixture", description: null, prompt: "Finish the fixture.", workMode: "standard" },
      workspace: { cwd: WORKSPACE, repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: "session", driverKind: "opencode_server", protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
      completionContract: { id: randomUUID(), sha256: "0".repeat(64), schemaVersion: "paperclip.completion-contract.v1",
        contract: { revision: "1", objective: "Finish the fixture.", criteria: [{ id: "objective", requirement: "Finish the fixture." }] } },
      interactionResponses: [], credentialBindings: [],
    }), { codexTransportFactory: () => transport, workingDirectoryAuthority: "remote_runner",
      environment: { PAPERCLIP_WORKSPACE_CWD: WORKSPACE }, dynamicTools });
    return { transport, backend, dynamicTools };
  }

  const identity = { ...binding, sessionId: "session" };
  it.each([
    ["task", "thread/start"], ["chat", "thread/start"], ["task", "thread/resume"], ["chat", "thread/resume"],
  ] as const)("names finish and block for a %s on %s", async (kind, method) => {
    let { transport, backend, dynamicTools } = open(kind);
    const session = await backend.openSession({ identity, workingDirectory: WORKSPACE });
    if (method === "thread/resume") {
      const snapshot = await session.snapshot();
      ({ transport, backend, dynamicTools } = open(kind));
      transport.readResponse = { thread: { id: transport.threadId, sessionId: transport.providerSessionId, cwd: WORKSPACE, turns: [] } };
      expect(await backend.recoverSession!(snapshot, { signal: new AbortController().signal })).toMatchObject({ recovered: true });
    }
    const sent = transport.calls.find(call => call.method === method)?.params.dynamicTools as Array<{ name: string }>;
    const names = sent.map(tool => tool.name);
    expect(names).toEqual([...dynamicTools.map(tool => tool.name), "paperclip_finish", "paperclip_block"]);
    expect(dynamicTools.length).toBeGreaterThan(50);
    expect(openCodeProxyOffersCompletionTools(sent)).toBe(true);
  });
});
