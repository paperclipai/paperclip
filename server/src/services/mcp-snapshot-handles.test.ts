import { describe, expect, it } from "vitest";
import { validateToolContent } from "./tool-content-guards.js";
import {
  McpSnapshotHandleStore,
  prepareMcpResultSnapshotHandles,
  resolveMcpArgumentSnapshotHandles,
  restoreMcpResultSnapshotHandles,
  SnapshotReferenceExpiredError,
} from "./mcp-snapshot-handles.js";

const scope = {
  companyId: "company-1",
  scopeKey: "conn-confluence",
  agentId: "agent-1",
};

describe("mcp-snapshot-handles", () => {
  it("carries a Confluence snapshot.token through validateToolContent via an opaque handle while keeping redaction intact", async () => {
    const store = new McpSnapshotHandleStore();
    const rawToken = "v1.draft-revision-abc123";
    const mcpResult = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            id: "123456",
            status: "draft",
            version: { number: 3 },
            snapshot: { token: rawToken },
            apiKey: "sk-sibling-secret-999999",
          }),
        },
      ],
    };

    const { sanitizedResult, handlesByPath } = prepareMcpResultSnapshotHandles(
      store,
      mcpResult,
      scope,
    );
    const validation = await validateToolContent({
      value: sanitizedResult,
      direction: "result",
      sensitiveMode: "redact",
      promptInjectionMode: "block",
    });

    expect(validation.summary.summary).not.toContain(rawToken);
    expect(validation.summary.summary).toContain("***REDACTED***");
    expect(validation.summary.summary).not.toContain("sk-sibling-secret-999999");

    const delivered = restoreMcpResultSnapshotHandles(validation.value, handlesByPath) as {
      content: Array<{ text: string }>;
    };
    const parsed = JSON.parse(delivered.content[0].text);
    expect(parsed.version).toEqual({ number: 3 });
    expect(parsed.apiKey).toBe("***REDACTED***");
    expect(parsed.snapshot.token).toMatch(/^paperclip_snapshot_ref_[0-9a-f]{32}$/);
    expect(parsed.snapshot.token).not.toBe(rawToken);

    const resolvedArgs = resolveMcpArgumentSnapshotHandles(
      store,
      {
        contentId: "123456",
        snapshot: { token: parsed.snapshot.token },
      },
      scope,
    );
    expect(resolvedArgs).toEqual({
      contentId: "123456",
      snapshot: { token: rawToken },
    });
  });

  it("handles structuredContent snapshot.token and top-level snapshotToken fields", async () => {
    const store = new McpSnapshotHandleStore();
    const rawToken = "rev-token-structured-42";
    const result = {
      structuredContent: {
        id: "789",
        snapshot: { token: rawToken },
        snapshotToken: "flat-snapshot-99",
      },
    };

    const { sanitizedResult, handlesByPath } = prepareMcpResultSnapshotHandles(store, result, scope);
    const validation = await validateToolContent({
      value: sanitizedResult,
      direction: "result",
      sensitiveMode: "redact",
      promptInjectionMode: "block",
    });
    expect(validation.summary.summary).not.toContain(rawToken);
    expect(validation.summary.summary).not.toContain("flat-snapshot-99");

    const restored = restoreMcpResultSnapshotHandles(validation.value, handlesByPath) as {
      structuredContent: { snapshot: { token: string }; snapshotToken: string };
    };
    expect(restored.structuredContent.snapshot.token).toMatch(/^paperclip_snapshot_ref_[0-9a-f]{32}$/);
    expect(restored.structuredContent.snapshotToken).toMatch(/^paperclip_snapshot_ref_[0-9a-f]{32}$/);

    const resolved = resolveMcpArgumentSnapshotHandles(
      store,
      {
        snapshot: { token: restored.structuredContent.snapshot.token },
        snapshotToken: restored.structuredContent.snapshotToken,
      },
      scope,
    );
    expect(resolved).toEqual({
      snapshot: { token: rawToken },
      snapshotToken: "flat-snapshot-99",
    });
  });

  it("refuses to mint handles for credential-prefixed values or error responses", async () => {
    const store = new McpSnapshotHandleStore();
    const credResult = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            snapshot: { token: "sk-proj-not-a-snapshot-secret" },
          }),
        },
      ],
    };
    const { sanitizedResult, handlesByPath } = prepareMcpResultSnapshotHandles(
      store,
      credResult,
      scope,
    );
    expect(handlesByPath.size).toBe(0);
    const validation = await validateToolContent({
      value: sanitizedResult,
      direction: "result",
      sensitiveMode: "redact",
      promptInjectionMode: "block",
    });
    const delivered = validation.value as { content: Array<{ text: string }> };
    expect(JSON.parse(delivered.content[0].text).snapshot.token).toBe("***REDACTED***");

    const errPrep = prepareMcpResultSnapshotHandles(
      store,
      { isError: true, content: [{ type: "text", text: JSON.stringify({ snapshot: { token: "t" } }) }] },
      scope,
    );
    expect(errPrep.handlesByPath.size).toBe(0);
  });

  it("enforces company, connection, agent, and TTL scoping on handle resolution", () => {
    let now = 1_000_000;
    const store = new McpSnapshotHandleStore({ ttlMs: 5_000, now: () => now });
    const handle = store.mint("rev-1", scope);

    expect(() =>
      resolveMcpArgumentSnapshotHandles(store, { token: handle }, { ...scope, companyId: "company-2" }),
    ).toThrow(SnapshotReferenceExpiredError);
    expect(() =>
      resolveMcpArgumentSnapshotHandles(store, { token: handle }, { ...scope, scopeKey: "other-conn" }),
    ).toThrow(SnapshotReferenceExpiredError);
    expect(() =>
      resolveMcpArgumentSnapshotHandles(store, { token: handle }, { ...scope, agentId: "agent-2" }),
    ).toThrow(SnapshotReferenceExpiredError);

    now += 6_000;
    expect(() =>
      resolveMcpArgumentSnapshotHandles(store, { token: handle }, scope),
    ).toThrow(SnapshotReferenceExpiredError);
  });
});
