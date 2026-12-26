import { describe, expect, it } from "vitest";
import { redactEventPayload } from "../redaction.js";

describe("tool result artifact redaction", () => {
  it("keeps a large credential-bearing result parseable as JSON", () => {
    const value = { message: "Bearer abc", padding: "x".repeat(5000) };
    const text = JSON.stringify(redactEventPayload({ value })?.value);
    const parsed = JSON.parse(text);
    expect(parsed.message).not.toContain("abc");
    expect(parsed.padding).toHaveLength(5000);
  });

  it("redacts header text embedded in object keys", async () => {
    const { saveToolInvocationResultArtifact } = await import("../services/tool-invocation-result-artifacts.js");
    let content = "";
    const db = {
      insert: () => ({
        values: (v: { content: string }) => {
          content = v.content;
          return { onConflictDoUpdate: () => ({ returning: async () => [{ id: "a" }] }) };
        },
      }),
    } as never;
    const value = { "Authorization: Bearer example-secret": "ok", padding: "x".repeat(5000) };
    await saveToolInvocationResultArtifact(db, { companyId: "c", invocationId: "i", value });
    expect(content).not.toContain("example-secret");
    expect(JSON.parse(content).padding).toHaveLength(5000);
  });

  it("redacts values under dotted secret keys like the audit summary does", async () => {
    const { saveToolInvocationResultArtifact } = await import("../services/tool-invocation-result-artifacts.js");
    let content = "";
    const db = {
      insert: () => ({
        values: (v: { content: string }) => {
          content = v.content;
          return { onConflictDoUpdate: () => ({ returning: async () => [{ id: "a" }] }) };
        },
      }),
    } as never;
    const value = { "service.apiKey": "plain-pass-123", padding: "x".repeat(5000) };
    await saveToolInvocationResultArtifact(db, { companyId: "c", invocationId: "i", value });
    expect(content).not.toContain("plain-pass-123");
    expect(JSON.parse(content).padding).toHaveLength(5000);
  });

  it("keeps message text whose credential was already redacted", async () => {
    const { saveToolInvocationResultArtifact } = await import("../services/tool-invocation-result-artifacts.js");
    let content = "";
    const db = {
      insert: () => ({
        values: (v: { content: string }) => {
          content = v.content;
          return { onConflictDoUpdate: () => ({ returning: async () => [{ id: "a" }] }) };
        },
      }),
    } as never;
    const value = { message: "result text ending in Bearer abc", padding: "x".repeat(5000) };
    await saveToolInvocationResultArtifact(db, { companyId: "c", invocationId: "i", value });
    const parsed = JSON.parse(content);
    expect(parsed.message).toContain("result text ending in");
    expect(parsed.message).not.toContain("abc");
  });
});
