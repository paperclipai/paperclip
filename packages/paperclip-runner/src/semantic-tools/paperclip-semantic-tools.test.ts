import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createCapabilityProviderNeutralBinding } from "./provider-neutral.js";
import { createSkillAction } from "../protocol-actions/create-skill.js";
import { listAgentsCodeModeExample } from "../protocol-actions/list-agents.js";
import { getTaskHistoryAction } from "../protocol-actions/get-task-history.js";
import { getAgentInstructionHistoryAction } from "../protocol-actions/get-agent-instruction-history.js";
import { restoreAgentInstructionsAction } from "../protocol-actions/restore-agent-instructions.js";

import type { PaperclipSemanticActionBinding } from "./types.js";
import { PaperclipSemanticDispatcher } from "./paperclip-dispatcher.js";
import type {
  PaperclipSemanticIdempotencyClaim,
  PaperclipSemanticIdempotencyStore,
  PaperclipSemanticRunContext,
  PaperclipSemanticStoredOutcome,
  PaperclipSemanticToolCall,
} from "./types.js";
import {
  PAPERCLIP_SEMANTIC_REDACTED,
  inspectPaperclipSemanticValue,
  redactPaperclipSemanticValue,
} from "./redaction.js";
import {
  validatePrpEvent,
  type PrpEvent,
  type PrpSemanticToolEnvelope,
} from "../protocol/replay-contract.js";

const correlation = {
  runId: "run_semantic_test",
  normalizedSessionId: "session_semantic_test",
  turnId: "turn_semantic_test",
  itemId: "item_semantic_test",
};

describe("run-scoped semantic tool authority", () => {
  it("masks qualified credential fields and standalone opaque bearer values in audit copies", () => {
    expect(redactPaperclipSemanticValue({ authorizationHeader: "abcdefghijkl", apiKeyProduction: "sensitivevalue", body: "Bearer abcdefghijkl" }))
      .toEqual({ authorizationHeader: PAPERCLIP_SEMANTIC_REDACTED, apiKeyProduction: PAPERCLIP_SEMANTIC_REDACTED, body: PAPERCLIP_SEMANTIC_REDACTED });
  });
  it("redacts and detects JSON-escaped query secret values without corrupting surrounding JSON", () => {
    const escapedStart = '{"url":"https://example.com/files?token=\\/opaque-secret-0123456789"}';
    const escapedMid = '{"url":"https://example.com/files?token=opaque\\/secret-0123456789"}';
    const escapedQuoteMid = '{"url":"https://example.com/files?token=opaque\\"secret-0123456789"}';
    const escapedQuoteStart = '{"url":"https://example.com/files?token=\\"opaque-secret-0123456789"}';
    const escapedQuotePunct = JSON.stringify({
      url: 'https://example.com/files?token=prefix",suffixsecretvalue',
      note: 'see https://example.com/files?token=prefix",suffixsecretvalue now',
      keep: "visible",
    });
    const escapedAmp = '{"url":"https://example.com/files?token=opaque-secret-0123456789\\u0026keep=1"}';
    for (const sample of [escapedStart, escapedMid, escapedQuoteMid, escapedQuoteStart, escapedAmp]) {
      expect(inspectPaperclipSemanticValue({ body: sample }).containsProtectedData).toBe(true);
      for (const preserveTransferCapabilities of [false, true]) {
        const redacted = redactPaperclipSemanticValue(
          { body: sample },
          { preserveTransferCapabilities },
        ) as { body: string };
        expect(redacted.body).not.toContain("opaque");
        expect(redacted.body).not.toContain("secret-0123456789");
        expect(() => JSON.parse(redacted.body)).not.toThrow();
      }
    }
    expect(inspectPaperclipSemanticValue({ body: escapedQuotePunct }).containsProtectedData).toBe(true);
    for (const preserveTransferCapabilities of [false, true]) {
      const redactedPunct = redactPaperclipSemanticValue(
        { body: escapedQuotePunct },
        { preserveTransferCapabilities },
      ) as { body: string };
      expect(redactedPunct.body).not.toContain("prefix");
      expect(redactedPunct.body).not.toContain("suffixsecretvalue");
      const parsedPunct = JSON.parse(redactedPunct.body) as { url: string; note: string; keep: string };
      expect(parsedPunct.url).toBe("https://example.com/files?token=[REDACTED]");
      expect(parsedPunct.note).toBe("see https://example.com/files?token=[REDACTED] now");
      expect(parsedPunct.keep).toBe("visible");
    }
    const ampParsed = JSON.parse((redactPaperclipSemanticValue({ body: escapedAmp }) as { body: string }).body) as { url: string };
    expect(ampParsed.url).toBe("https://example.com/files?token=[REDACTED]&keep=1");

    const nestedJson = JSON.stringify({
      payload: JSON.stringify({
        url: "https://example.com/files?token=opaque-secret-0123456789",
        punctUrl: 'https://example.com/files?token=prefix",suffixsecretvalue',
        keep: "visible",
      }),
      rawUrl: JSON.stringify("https://example.com/files?token=opaque-secret-0123456789"),
      deep: JSON.stringify({
        nested: JSON.stringify({
          url: "https://example.com/files?token=opaque-secret-0123456789",
          keep: "deep-visible",
        }),
      }),
    });
    for (const preserveTransferCapabilities of [false, true]) {
      const redactedNested = redactPaperclipSemanticValue(
        { body: nestedJson },
        { preserveTransferCapabilities },
      ) as { body: string };
      expect(redactedNested.body).not.toContain("opaque-secret-0123456789");
      expect(redactedNested.body).not.toContain("suffixsecretvalue");
      const outer = JSON.parse(redactedNested.body) as { payload: string; rawUrl: string; deep: string };
      const inner = JSON.parse(outer.payload) as { url: string; punctUrl: string; keep: string };
      expect(inner.url).toBe("https://example.com/files?token=[REDACTED]");
      expect(inner.punctUrl).toBe("https://example.com/files?token=[REDACTED]");
      expect(inner.keep).toBe("visible");
      expect(JSON.parse(outer.rawUrl)).toBe("https://example.com/files?token=[REDACTED]");
      const deepOuter = JSON.parse(outer.deep) as { nested: string };
      const deepInner = JSON.parse(deepOuter.nested) as { url: string; keep: string };
      expect(deepInner.url).toBe("https://example.com/files?token=[REDACTED]");
      expect(deepInner.keep).toBe("deep-visible");
    }

    // JSON property names carrying credentials are still redacted, large 64-bit
    // integers preserve exact precision, and deeply nested JSON arrays never overflow.
    const credentialInKey = JSON.stringify({ "Bearer abcdefghijklmnop": "visible" });
    const spoofedMarkerBody = `{"x":${String.fromCharCode(0xe002)}Bearer abcdefghijklmnop${String.fromCharCode(0xe003)}}`;
    const bigIntJson = '{"id":9007199254740993,"url":"https://example.com/files?token=opaque-secret-0123456789"}';
    const deeplyNestedArrays = `${"[".repeat(5000)}"https://example.com/files?token=opaque-secret-0123456789"${"]".repeat(5000)}`;
    for (const preserveTransferCapabilities of [false, true]) {
      const redactedKey = redactPaperclipSemanticValue(
        { body: credentialInKey },
        { preserveTransferCapabilities },
      ) as { body: string };
      expect(redactedKey.body).not.toContain("abcdefghijklmnop");
      expect(JSON.parse(redactedKey.body)).toEqual({ "[REDACTED]": "visible" });

      const redactedSpoofedMarker = redactPaperclipSemanticValue(
        { body: spoofedMarkerBody },
        { preserveTransferCapabilities },
      ) as { body: string };
      expect(redactedSpoofedMarker.body).not.toContain("abcdefghijklmnop");
      expect(redactedSpoofedMarker.body).toContain("[REDACTED]");

      const redactedBigInt = redactPaperclipSemanticValue(
        { body: bigIntJson },
        { preserveTransferCapabilities },
      ) as { body: string };
      expect(redactedBigInt.body).toBe('{"id":9007199254740993,"url":"https://example.com/files?token=[REDACTED]"}');

      const redactedDeep = redactPaperclipSemanticValue(
        { body: deeplyNestedArrays },
        { preserveTransferCapabilities },
      ) as { body: string };
      expect(redactedDeep.body).not.toContain("opaque-secret-0123456789");
      expect(redactedDeep.body).toContain("token=[REDACTED]");
    }
  });
  it("preserves credential-related prose and metadata in diagnostic copies", () => {
    const value = {
      body: "Use a secret manager for credential handling and bearer authentication with bearer tokens.",
      tokenBudget: 4000, tokenPolicy: "least privilege", credentialHandling: "harness",
    };
    expect(redactPaperclipSemanticValue(value)).toEqual(value);
    expect(redactPaperclipSemanticValue({ credentials: { provider: "opaque-value" }, passwordValue: "opaque-value" }))
      .toEqual({ credentials: PAPERCLIP_SEMANTIC_REDACTED, passwordValue: PAPERCLIP_SEMANTIC_REDACTED });
    expect(redactPaperclipSemanticValue({ body: "Bearer opaque-credential-value" })).toEqual({ body: PAPERCLIP_SEMANTIC_REDACTED });
  });

  it("keeps durable receipts fail-closed while preserving validated short-lived transfer capabilities on live semantic returns", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const spoofedBearer = "notion_file_upload_grant_0123456789abcdef";
    const expiringJwt = [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ url: "receipts/r-1.pdf", iat: nowSeconds, exp: nowSeconds + 900 })).toString("base64url"),
      "signed_payload_signature_value_012345",
    ].join(".");
    const longLivedLoginJwt = [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ sub: "user-1", iat: nowSeconds, exp: nowSeconds + 365 * 86400 })).toString("base64url"),
      "login_payload_signature_value_012345",
    ].join(".");
    const supabaseUrl = `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${expiringJwt}&download=r-1.pdf`;
    const genericLoginFileUrl = `https://example.com/files?token=${longLivedLoginJwt}`;
    const gcsUrl =
      "https://storage.googleapis.com/uploads-bucket/r-1.pdf?" +
      [
        "X-Goog-Algorithm=GOOG4-RSA-SHA256",
        "X-Goog-Credential=uploader%40paperclip-proj.iam.gserviceaccount.com%2F20261204%2Fauto%2Fstorage%2Fgoog4_request",
        "X-Goog-Date=20261204T220000Z",
        "X-Goog-Expires=900",
        "X-Goog-SignedHeaders=host",
        `X-Goog-Signature=${"abcdef0123456789".repeat(8)}`,
      ].join("&");
    const presignedPost = {
      url: "https://uploads-example.s3.us-east-1.amazonaws.com/",
      fields: {
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": "ASIAEXAMPLEKEYID0001/20261204/us-east-1/s3/aws4_request",
        "X-Amz-Date": "20261204T220000Z",
        "X-Amz-Security-Token": "IQoJb3JpZ2luEXAMPLESESSION/token+value=",
        Policy: Buffer.from(JSON.stringify({ expiration: "2026-12-05T00:00:00Z", conditions: [] })).toString("base64"),
        "X-Amz-Signature": "0123456789abcdef".repeat(4),
      },
    };
    const payload = {
      document: {
        id: "doc-1",
        key: "upload-grant",
        title: "Upload Grant",
        body: JSON.stringify({
          upload_url: "https://api.notion.com/v1/mcp/file_uploads/12345678-1234-4123-8123-123456789abc/send",
          upload_headers: { authorization: `Bearer ${spoofedBearer}` },
          presignedPost,
          supabaseUrl,
          gcsUrl,
          genericLoginFileUrl,
          apiKey: "sk_live_sibling_secret_0123456789",
        }),
      },
    };
    // Default redaction stays fail-closed for durable receipts/logs.
    const durableRedacted = JSON.stringify(redactPaperclipSemanticValue(payload));
    expect(durableRedacted).not.toContain(spoofedBearer);
    expect(durableRedacted).not.toContain("IQoJb3JpZ2luEXAMPLESESSION");
    expect(durableRedacted).not.toContain(expiringJwt);
    expect(durableRedacted).not.toContain(longLivedLoginJwt);
    expect(durableRedacted).not.toContain("sk_live_sibling_secret_0123456789");

    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      bindings: [binding("read_document", payload)],
    });
    const dispatched = await dispatcher.dispatch({
      operationId: "read_document",
      callId: "call-transfer-live",
      runId: correlation.runId,
      correlation,
      input: { key: "upload-grant" },
    });
    expect(dispatched.ok).toBe(true);
    if (!dispatched.ok) throw new Error("expected success");
    const liveBody = JSON.parse((dispatched.value as { document: { body: string } }).document.body);
    // Document text is not a trusted Notion MCP upload response, so spoofed
    // upload_headers.authorization and generic login JWT URLs must fail closed.
    expect(liveBody.upload_headers.authorization).toBe(PAPERCLIP_SEMANTIC_REDACTED);
    expect(liveBody.presignedPost).toEqual(presignedPost);
    expect(liveBody.supabaseUrl).toBe(supabaseUrl);
    expect(liveBody.gcsUrl).toBe(gcsUrl);
    expect(liveBody.genericLoginFileUrl).not.toContain(longLivedLoginJwt);
    expect(liveBody.apiKey).toBe(PAPERCLIP_SEMANTIC_REDACTED);
    // Durable receipt must stay fail-closed redacted.
    expect(dispatched.resultReceipt.content.redactionDisposition).toBe("redacted");
    expect(JSON.stringify(dispatched.resultReceipt)).not.toContain(spoofedBearer);
    expect(JSON.stringify(dispatched.resultReceipt)).not.toContain("IQoJb3JpZ2luEXAMPLESESSION");
    expect(JSON.stringify(dispatched.resultReceipt)).not.toContain(expiringJwt);
  });

  it("projects only bound and currently authorized actions", async () => {
    let context = runContext({
      actorClaims: ["discovery:tasks:read", "discovery:agents:read"],
      delegatedClaims: ["discovery:tasks:read"],
    });
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => context,
      bindings: [
        binding("get_task_context", { task: { id: "task_semantic_test" } }),
        binding("search_tasks", { tasks: [] }),
      ],
    });

    await expect(
      dispatcher.listAlwaysAvailableTools(correlation.runId),
    ).resolves.toMatchObject([{ name: "get_task_context" }]);
    await expect(
      dispatcher.discoverTools({ runId: correlation.runId, query: "tasks" }),
    ).resolves.toMatchObject({
      operations: [{ name: "search_tasks" }],
      truncated: false,
    });

    context = runContext({
      actorClaims: ["discovery:tasks:read"],
      delegatedClaims: [],
    });
    await expect(
      dispatcher.discoverTools({ runId: correlation.runId, query: "tasks" }),
    ).resolves.toMatchObject({ operations: [] });
    expect(JSON.stringify(dispatcher.authorizationRecords())).not.toContain(
      "list_agents",
    );
  });

  it("publishes a working Code Mode filter for visible agents", async () => {
    const claims = ["discovery:agents:read"];
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext({ actorClaims: claims, delegatedClaims: claims }),
      bindings: [binding("list_agents", { actors: [] })],
    });
    const { operations } = await dispatcher.discoverTools({ runId: correlation.runId, query: "list_agents" });
    const live = createCapabilityProviderNeutralBinding("live_codex").contracts.find(tool => tool.name === "list_agents")!;
    const discovered = operations.find(tool => tool.name === "list_agents");
    expect(discovered?.description).toContain(listAgentsCodeModeExample);
    expect(live.description).toContain(listAgentsCodeModeExample);
    const filter = runInNewContext(`async (paperclip, args) => { ${listAgentsCodeModeExample} }`);
    const match = { id: "a", name: "Ada" };
    for (const actors of [[], [match, { id: "b", name: "Ben" }]]) {
      const result = await filter({ list_agents: async () => ({ actors }) }, { name: "Ada" });
      expect(result).toEqual(actors.length ? [match] : []);
    }
  });

  it("identifies active-task comments and discovers separate progress audit tools in registered history contracts", async () => {
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      bindings: [binding("get_task_history", { comments: [] })],
    });
    const tools = await dispatcher.listAlwaysAvailableTools(correlation.runId);
    const history = tools.find(tool => tool.name === "get_task_history")!;
    const live = createCapabilityProviderNeutralBinding("live_codex").contracts.find(tool => tool.name === "get_task_history")!;
    for (const description of [history.description, live.description, getTaskHistoryAction.scenario.descriptor.description]) {
      expect(description).toContain("comments on the active task only");
      expect(description).toContain("get_task does not change the active task");
      expect(description).toContain("not a status or assignment audit");
      expect(description).toMatch(/search_api.*timeline.*issue activity.*call_api/);
    }
    expect(history.inputSchema).toEqual(live.inputSchema);
    expect(history.inputSchema.properties).not.toHaveProperty("taskId");
    expect(history.inputSchema.additionalProperties).toBe(false);
    expect(history.annotations.requiredClaims).toEqual([]);
  });

  it("distinguishes authored skills from source imports in the actual discovered and provider tool contracts", async () => {
    const apiClaims = ["api:discover", "api:call"];
    let context = runContext({ actorClaims: apiClaims, delegatedClaims: apiClaims });
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => context,
      bindings: [binding("create_skill", {}), binding("search_api", {}), binding("call_api", {})],
    });
    const discovery = await dispatcher.discoverTools({ runId: correlation.runId, query: "create skill", namespace: "skills" });
    expect(discovery.operations).toHaveLength(1);
    const authored = discovery.operations[0]!;
    expect(authored.name).toBe("create_skill");
    const live = createCapabilityProviderNeutralBinding("live_codex").contracts.find(tool => tool.name === "create_skill")!;
    for (const description of [authored.description, live.description, createSkillAction.scenario.descriptor.description]) {
      expect(description).toMatch(/new(?:ly)? authored/i);
      expect(description).toMatch(/existing skill.*import.*install/i);
      expect(description).toMatch(/source provenance/i);
      expect(description).toMatch(/search_api.*call_api/);
      expect(description).toMatch(/SKILL\.md is in a local directory.*even when the company library has no match.*instead of copying/);
      expect(description).toContain("does not assign");
    }
    expect(live.inputSchema).toEqual(authored.inputSchema);
    expect(authored.inputSchema.properties).not.toHaveProperty("source");
    expect(authored.inputSchema.required).toContain("idempotencyKey");
    const apiTools = await dispatcher.discoverTools({ runId: correlation.runId, query: "API", namespace: "api_fallback" });
    expect(apiTools.operations.map(tool => tool.name).sort()).toEqual(["call_api", "search_api"]);
    context = runContext();
    await expect(dispatcher.discoverTools({ runId: correlation.runId, query: "API", namespace: "api_fallback" }))
      .resolves.toMatchObject({ operations: [] });
    context = runContext({ actorCompanyId: "foreign_company" });
    await expect(dispatcher.discoverTools({ runId: correlation.runId, query: "create skill", namespace: "skills" }))
      .resolves.toMatchObject({ operations: [] });
  });

  it("rechecks ownership after projection and before invocation", async () => {
    let context = runContext();
    let executions = 0;
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => context,
      bindings: [
        {
          operationId: "get_task_context",
          execute: () => {
            executions += 1;
            return { value: { task: "visible" } };
          },
        },
      ],
    });

    expect(
      await dispatcher.listAlwaysAvailableTools(correlation.runId),
    ).toHaveLength(1);
    context = runContext({ executionRunId: "run_replaced" });
    const result = await dispatcher.dispatch(call("get_task_context", {}));

    expect(result).toMatchObject({
      ok: false,
      error: { code: "task_ownership_denied" },
    });
    expect(executions).toBe(0);
  });

  it("rejects forged scope while passing credential content unchanged to authorized bindings", async () => {
    let executions = 0;
    const query = "Find Authorization: Bearer intentional-credential";
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () =>
        runContext({
          actorClaims: ["discovery:tasks:read"],
          delegatedClaims: ["discovery:tasks:read"],
        }),
      bindings: [
        {
          operationId: "search_tasks",
          execute: ({ input }) => {
            expect(input).toEqual({ query });
            executions += 1;
            return { value: { tasks: [] } };
          },
        },
      ],
    });

    await expect(
      dispatcher.dispatch(call("search_tasks", { companyId: "forged" })),
    ).resolves.toMatchObject({ ok: false, error: { code: "input_invalid" } });
    await expect(
      dispatcher.dispatch(
        call("search_tasks", { query }),
      ),
    ).resolves.toMatchObject({
      ok: true,
    });
    expect(executions).toBe(1);
    expect(JSON.stringify(dispatcher.authorizationRecords())).not.toContain("intentional-credential");
  });

  it("redacts binding output and emits schema-valid digest-only receipts", async () => {
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      bindings: [
        binding("get_task_context", {
          task: { id: "task_semantic_test" },
          accessToken: "sk_should-never-cross",
        }),
      ],
    });
    const result = await dispatcher.dispatch(call("get_task_context", {}));

    expect(result).toMatchObject({
      ok: true,
      value: { accessToken: PAPERCLIP_SEMANTIC_REDACTED },
      duplicate: false,
    });
    expect(JSON.stringify(result)).not.toContain("sk_should-never-cross");
    if (!result.ok) throw new Error("expected success");
    expect(
      validatePrpEvent(event("mcp_app.tool_input", result.inputReceipt)).ok,
    ).toBe(true);
    expect(
      validatePrpEvent(event("mcp_app.tool_result", result.resultReceipt)).ok,
    ).toBe(true);
  });

  it("fails mutations closed when no idempotency store is configured", async () => {
    let executions = 0;
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      bindings: [
        {
          operationId: "write_document",
          execute: () => {
            executions += 1;
            return { value: mutationReceipt("write-command") };
          },
        },
      ],
    });

    const result = await dispatcher.dispatch(
      call("write_document", writeDocumentInput()),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "receipt_store_unavailable" },
    });
    expect(executions).toBe(0);
  });

  it("replays exact mutation retries and rejects key reuse with changed input", async () => {
    let executions = 0;
    const input = { ...writeDocumentInput(), body: "Credential handling: Authorization: Bearer intentional-document-credential" };
    const store = new MemoryIdempotencyStore();
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      idempotencyStore: store,
      bindings: [
        {
          operationId: "write_document",
          execute: ({ input: executedInput }) => {
            expect(executedInput).toEqual(input);
            executions += 1;
            return {
              value: mutationReceipt("write-command"),
              code: "document_written",
              stateRevision: 7,
              references: [
                { kind: "document_revision", id: "revision_semantic_test" },
              ],
            };
          },
        },
      ],
    });

    const first = await dispatcher.dispatch(
      call("write_document", input, "call_write_first"),
    );
    const retry = await dispatcher.dispatch(
      call("write_document", input, "call_write_retry"),
    );
    const conflict = await dispatcher.dispatch(
      call(
        "write_document",
        { ...input, body: "Different body" },
        "call_write_conflict",
      ),
    );

    expect(first).toMatchObject({
      ok: true,
      duplicate: false,
      stateRevision: 7,
    });
    expect(retry).toMatchObject({
      ok: true,
      duplicate: true,
      stateRevision: 7,
    });
    expect(conflict).toMatchObject({
      ok: false,
      error: { code: "idempotency_conflict" },
    });
    expect(executions).toBe(1);
    expect(JSON.stringify(dispatcher.authorizationRecords())).not.toContain("intentional-document-credential");
    if (!first.ok || !retry.ok) throw new Error("expected successes");
    expect(retry.resultReceipt.operationReceiptId).toBe(
      first.resultReceipt.operationReceiptId,
    );
    expect(retry.resultReceipt.duplicateOfReceiptId).toBe(
      first.resultReceipt.operationReceiptId,
    );
  });

  it("recovers a completed mutation when the primary receipt commit fails", async () => {
    let executions = 0;
    const store = new MemoryIdempotencyStore({ failCompleteOnce: true });
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      idempotencyStore: store,
      bindings: [
        {
          operationId: "write_document",
          execute: () => {
            executions += 1;
            return { value: mutationReceipt("write-recovered") };
          },
        },
      ],
    });

    const first = await dispatcher.dispatch(
      call("write_document", writeDocumentInput(), "call_recovery_first"),
    );
    const retry = await dispatcher.dispatch(
      call("write_document", writeDocumentInput(), "call_recovery_retry"),
    );

    expect(first).toMatchObject({ ok: true, duplicate: false });
    expect(retry).toMatchObject({ ok: true, duplicate: true });
    expect(executions).toBe(1);
    expect(store.recoveryCount).toBe(1);
  });

  it("reports an in-progress retry without running a concurrent mutation", async () => {
    const store = new MemoryIdempotencyStore();
    let releaseExecution!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    let executions = 0;
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      idempotencyStore: store,
      bindings: [
        {
          operationId: "write_document",
          execute: async () => {
            executions += 1;
            await blocked;
            return { value: mutationReceipt("write-concurrent") };
          },
        },
      ],
    });

    const first = dispatcher.dispatch(
      call("write_document", writeDocumentInput(), "call_concurrent_first"),
    );
    await store.claimed;
    const retry = await dispatcher.dispatch(
      call("write_document", writeDocumentInput(), "call_concurrent_retry"),
    );
    expect(retry).toMatchObject({
      ok: false,
      error: { code: "idempotency_in_progress", retryable: true },
    });
    expect(executions).toBe(1);
    releaseExecution();
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it("releases an unused mutation claim when authority changes before execution", async () => {
    const store = new MemoryIdempotencyStore();
    let lookups = 0;
    let executions = 0;
    const dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: () => {
        lookups += 1;
        return runContext({
          executionRunId: lookups === 2 ? "run_reassigned" : correlation.runId,
        });
      },
      idempotencyStore: store,
      bindings: [
        {
          operationId: "write_document",
          execute: () => {
            executions += 1;
            return { value: mutationReceipt("write-after-recheck") };
          },
        },
      ],
    });

    await expect(
      dispatcher.dispatch(
        call("write_document", writeDocumentInput(), "call_stale_authority"),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "task_ownership_denied" },
    });
    await expect(
      dispatcher.dispatch(
        call("write_document", writeDocumentInput(), "call_fresh_authority"),
      ),
    ).resolves.toMatchObject({ ok: true, duplicate: false });
    expect(executions).toBe(1);
  });

  it("fails closed when durable storage or binding metadata is invalid", async () => {
    let executions = 0;
    const unavailableStore = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      idempotencyStore: {
        claim: () => {
          throw new Error("store unavailable");
        },
        complete: () => undefined,
        recover: () => undefined,
        release: () => undefined,
      },
      bindings: [
        {
          operationId: "write_document",
          execute: () => {
            executions += 1;
            return { value: mutationReceipt("must-not-run") };
          },
        },
      ],
    });
    await expect(
      unavailableStore.dispatch(call("write_document", writeDocumentInput())),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "receipt_store_unavailable" },
    });

    const invalidBinding = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext(),
      bindings: [
        {
          operationId: "get_task_context",
          execute: () => ({ value: {}, code: "invalid code" }) as never,
        },
      ],
    });
    await expect(
      invalidBinding.dispatch(call("get_task_context", {})),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "binding_output_invalid" },
    });
    expect(executions).toBe(0);
  });

  it("denies cross-company contexts and malformed protocol identities", async () => {
    const crossCompany = new PaperclipSemanticDispatcher({
      contextProvider: () => runContext({ actorCompanyId: "company_other" }),
      bindings: [binding("get_task_context", {})],
    });
    await expect(
      crossCompany.listAlwaysAvailableTools(correlation.runId),
    ).resolves.toEqual([]);
    await expect(
      crossCompany.dispatch(call("get_task_context", {})),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "company_mismatch" },
    });

    const malformed = await crossCompany.dispatch({
      ...call("get_task_context", {}),
      callId: "bad call id",
    });
    expect(malformed).toMatchObject({
      ok: false,
      error: { code: "input_invalid" },
      inputReceipt: null,
      resultReceipt: null,
    });

    const malformedAuthority = new PaperclipSemanticDispatcher({
      contextProvider: () =>
        ({ ...runContext(), companyId: "bad company id" }) as never,
      bindings: [binding("get_task_context", {})],
    });
    await expect(
      malformedAuthority.listAlwaysAvailableTools(correlation.runId),
    ).resolves.toEqual([]);
    await expect(
      malformedAuthority.dispatch(call("get_task_context", {})),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "authority_context_invalid" },
    });
  });
});

function runContext(
  overrides: {
    actorClaims?: readonly string[];
    delegatedClaims?: readonly string[];
    actorCompanyId?: string;
    executionRunId?: string;
  } = {},
): PaperclipSemanticRunContext {
  return {
    runId: correlation.runId,
    companyId: "company_semantic_test",
    actor: {
      id: "actor_semantic_test",
      companyId: overrides.actorCompanyId ?? "company_semantic_test",
      status: "active",
      role: "engineer",
      claims: overrides.actorClaims ?? [],
    },
    activeTask: {
      id: "task_semantic_test",
      companyId: "company_semantic_test",
      assigneeActorId: "actor_semantic_test",
      executionRunId: overrides.executionRunId ?? correlation.runId,
      status: "in_progress",
      workMode: "standard",
    },
    delegatedClaims: overrides.delegatedClaims ?? [],
  };
}

function binding(
  operationId: PaperclipSemanticActionBinding["operationId"],
  value: Record<string, unknown>,
): PaperclipSemanticActionBinding {
  return {
    operationId,
    execute: () => ({ value: value as never }),
  };
}

function call(
  operationId: string,
  input: unknown,
  callId = `call_${operationId}`,
): PaperclipSemanticToolCall {
  return { runId: correlation.runId, callId, operationId, correlation, input };
}

function writeDocumentInput() {
  return {
    idempotencyKey: "write_semantic_test",
    key: "plan",
    title: "Plan",
    body: "Bounded body",
    baseRevisionId: null,
  };
}

function mutationReceipt(commandId: string) {
  return {
    commandId,
    disposition: "applied",
    stateRevision: 7,
    entityRefs: ["task_semantic_test"],
    scheduledWakeIds: [],
  };
}

function event(
  eventType: "mcp_app.tool_input" | "mcp_app.tool_result",
  receipt: PrpSemanticToolEnvelope,
): PrpEvent {
  return {
    schema: "paperclip.prp.event.v1",
    sourceEventId: `${eventType}:semantic_test`,
    sourceSeq: eventType === "mcp_app.tool_input" ? 1 : 2,
    sourceInstanceId: "runner_semantic_test",
    sourceKind: "runner",
    runId: correlation.runId,
    normalizedSessionId: correlation.normalizedSessionId,
    turnId: correlation.turnId,
    itemId: correlation.itemId,
    eventType,
    schemaVersion: 1,
    priority: 1,
    emittedAt: "2026-08-24T12:00:00.000Z",
    payload: { semantic_tool: receipt },
  } as PrpEvent;
}

class MemoryIdempotencyStore implements PaperclipSemanticIdempotencyStore {
  readonly #entries = new Map<
    string,
    {
      digest: string;
      token: string;
      outcome?: PaperclipSemanticStoredOutcome;
    }
  >();
  readonly #tokenToScope = new Map<string, string>();
  #sequence = 0;
  #failCompleteOnce: boolean;
  recoveryCount = 0;
  readonly claimed: Promise<void>;
  #resolveClaimed!: () => void;

  constructor(options: { failCompleteOnce?: boolean } = {}) {
    this.#failCompleteOnce = options.failCompleteOnce ?? false;
    this.claimed = new Promise<void>((resolve) => {
      this.#resolveClaimed = resolve;
    });
  }

  claim(input: {
    scope: string;
    operationId: PaperclipSemanticStoredOutcome["operationId"];
    inputDigest: string;
  }): PaperclipSemanticIdempotencyClaim {
    const existing = this.#entries.get(input.scope);
    if (existing !== undefined) {
      if (existing.digest !== input.inputDigest) return { kind: "conflict" };
      return existing.outcome === undefined
        ? { kind: "in_progress" }
        : { kind: "duplicate", outcome: structuredClone(existing.outcome) };
    }
    const token = `claim:${++this.#sequence}`;
    this.#entries.set(input.scope, { digest: input.inputDigest, token });
    this.#tokenToScope.set(token, input.scope);
    this.#resolveClaimed();
    return { kind: "claimed", token };
  }

  complete(token: string, outcome: PaperclipSemanticStoredOutcome): void {
    if (this.#failCompleteOnce) {
      this.#failCompleteOnce = false;
      throw new Error("primary receipt commit failed");
    }
    this.#storeOutcome(token, outcome);
  }

  recover(token: string, outcome: PaperclipSemanticStoredOutcome): void {
    this.recoveryCount += 1;
    this.#storeOutcome(token, outcome);
  }

  #storeOutcome(token: string, outcome: PaperclipSemanticStoredOutcome): void {
    const scope = this.#tokenToScope.get(token);
    const entry = scope === undefined ? undefined : this.#entries.get(scope);
    if (scope === undefined || entry?.token !== token) {
      throw new Error("unknown claim token");
    }
    entry.outcome = structuredClone(outcome);
  }

  release(token: string): void {
    const scope = this.#tokenToScope.get(token);
    if (scope !== undefined) this.#entries.delete(scope);
    this.#tokenToScope.delete(token);
  }
}

describe("instruction history contracts", () => {
  it("say current saves record no history and only listed pre-upgrade revisions restore", () => {
    const live = createCapabilityProviderNeutralBinding("live_codex").contracts;
    const history = live.find(tool => tool.name === "get_agent_instruction_history")!.description;
    const restore = live.find(tool => tool.name === "restore_agent_instructions")!.description;
    for (const description of [history, getAgentInstructionHistoryAction.live.descriptor.description])
      expect(description).toMatch(/Current saves keep only the current file and add no revision, so an empty list means Paperclip retains no earlier version/);
    for (const description of [restore, restoreAgentInstructionsAction.live.descriptor.description])
      expect(description).toContain("Only revisions returned by get_agent_instruction_history can be restored.");
  });
});
