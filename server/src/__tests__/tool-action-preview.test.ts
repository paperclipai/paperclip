import { describe, expect, it } from "vitest";
import {
  buildHumanizedActionPreview,
  isIdentifierArgumentKey,
} from "../services/tool-action-preview.js";
import { summarizeToolValue } from "../services/tool-content-guards.js";

function previewFor(
  args: unknown,
  tool: { name?: string; displayName?: string | null; risk?: string } = {},
) {
  return buildHumanizedActionPreview({
    tool: {
      name: tool.name ?? "connector.action",
      displayName: tool.displayName ?? "Perform action",
      risk: tool.risk ?? "write",
    },
    argumentsSummary: {
      summary: typeof args === "string" ? args : JSON.stringify(args),
    },
  });
}

describe("isIdentifierArgumentKey", () => {
  it("matches snake_case, kebab-case, and camelCase identifier keys", () => {
    for (const key of [
      "id",
      "thread_id",
      "thread-id",
      "threadId",
      "noteId",
      "userIds",
      "recordUuid",
      "apiKey",
      "accessToken",
      "contentHash",
      "sha256",
      "customerID",
    ]) {
      expect(isIdentifierArgumentKey(key), `expected ${key} to be filtered`).toBe(true);
    }
  });

  it("does not filter ordinary non-identifier words", () => {
    for (const key of ["valid", "paid", "grid", "subject", "channel", "body", "email", "monkey"]) {
      expect(isIdentifierArgumentKey(key), `expected ${key} to be kept`).toBe(false);
    }
  });
});

describe("buildHumanizedActionPreview", () => {
  it("keeps short flat payloads compact on one line and filters camelCase IDs", () => {
    const preview = previewFor(
      { noteId: "n1", body: "short" },
      { name: "mcp-remote-fixture:update_note", displayName: "Remote fixture update note" },
    );

    expect(preview).toBe("Remote fixture update note · **Body:** short");
    expect(preview).not.toContain("n1");
    expect(preview).not.toContain("\n\n");
  });

  it("unwraps single-key GraphQL/MCP envelope objects like { input: { ... } }", () => {
    const markdown = [
      "Hi Alex,",
      "",
      "We reviewed your invoice and applied the credit to your account.",
      "",
      "- Credit applied: $120.00",
      "- Updated receipt sent to billing@acme.com",
    ].join("\n");

    const preview = previewFor(
      {
        input: {
          threadId: "th_01JXYZ999999",
          textContent: "Hi Alex, We reviewed your invoice and applied the credit.",
          markdownContent: markdown,
        },
      },
      { name: "mcp.plain.replyToThread", displayName: "Reply to thread" },
    );

    expect(preview).toContain("Reply to thread");
    expect(preview).not.toContain("th_01JXYZ999999");
    expect(preview).not.toContain("Thread Id");
    expect(preview).toContain("Credit applied: $120.00");
    expect(preview).not.toContain("Text Content");
    expect(preview).not.toMatch(/```/);
  });

  it("builds a full preview from complete redacted parameters even when summarizeToolValue truncates at 4000 chars", () => {
    const longParagraph = "We audited the billing ledger and confirmed the adjustment applies to all active seats. ".repeat(24);
    const parameters = {
      input: {
        threadId: "th_01JXYZ999999",
        password: "super-secret-password",
        textContent: `Hi Alex,\n\n${longParagraph}`,
        markdownContent: `Hi Alex,\n\n**Summary:** ${longParagraph}\nAuthorization: Bearer sk_live_1234567890abcdef`,
      },
    };
    const argumentsSummary = summarizeToolValue(parameters);
    expect(argumentsSummary.summary.endsWith("...")).toBe(true);

    const preview = buildHumanizedActionPreview({
      tool: {
        name: "mcp.plain.replyToThread",
        displayName: "Reply to thread",
        risk: "write",
      },
      parameters,
      argumentsSummary,
    });

    expect(preview).toContain("Reply to thread");
    expect(preview).toContain("**Markdown Content:**");
    expect(preview).toContain("We audited the billing ledger");
    expect(preview).not.toContain("th_01JXYZ999999");
    expect(preview).not.toContain("super-secret-password");
    expect(preview).not.toContain("sk_live_1234567890abcdef");
    expect(preview).toContain("hidden for privacy");
  });

  it("unwraps nested single-key envelopes (data, payload, params, body, arguments) but keeps string body", () => {
    const nested = previewFor(
      {
        data: {
          params: {
            channel: "#support",
            message: "Deployment finished for the Europe cluster.\nAll health checks are green.",
          },
        },
      },
      { displayName: "Post update" },
    );
    expect(nested).toContain("**Channel:** #support");
    expect(nested).toContain("All health checks are green.");

    const stringBody = previewFor(
      { body: "Hello team" },
      { displayName: "Post note" },
    );
    expect(stringBody).toBe("Post note · **Body:** Hello team");
  });

  it("flattens shallow nested REST objects and formats short primitive arrays", () => {
    const body =
      "Hi Priya,\n\nAttached is the revised Q3 enterprise proposal with the updated seat count and onboarding schedule. Let us know if you would like to walk through it on Thursday.";
    const preview = previewFor(
      {
        to: ["priya@northwind.io", "finance@northwind.io"],
        recipient: {
          name: "Priya Anand",
          email: "priya@northwind.io",
          id: "usr_secret_987",
        },
        subject: "Revised Q3 enterprise proposal",
        body,
      },
      { name: "app.gmail.send_email", displayName: "Send email" },
    );

    expect(preview).toContain("**To:** priya@northwind.io, finance@northwind.io");
    expect(preview).toContain("**Recipient Name:** Priya Anand");
    expect(preview).toContain("**Recipient Email:** priya@northwind.io");
    expect(preview).toContain("**Subject:** Revised Q3 enterprise proposal");
    expect(preview).not.toContain("usr_secret_987");
    expect(preview).toContain(body);
  });

  it("truncates long primitive arrays gracefully and skips object arrays", () => {
    const preview = previewFor(
      {
        to: ["a@co.com", "b@co.com", "c@co.com", "d@co.com", "e@co.com", "f@co.com", "g@co.com"],
        attachments: [{ filename: "invoice.pdf" }],
      },
      { displayName: "Send email" },
    );

    expect(preview).toContain("**To:** a@co.com, b@co.com, c@co.com, d@co.com, e@co.com, +2 more");
    expect(preview).not.toContain("[object Object]");
    expect(preview).not.toContain("Attachments");
  });

  it("does not truncate long content fields at 140 chars and safely bounds very long bodies", () => {
    const mediumBody =
      "The release note covers the agreed accessibility checklist, rollout owners, support contacts, and readiness review for the public launch. Launch date: November 8, 2030.";
    expect(mediumBody.length).toBeGreaterThan(140);

    const mediumPreview = previewFor(
      { channel: "#launches", text: mediumBody },
      { displayName: "Post message" },
    );
    expect(mediumPreview).toContain("**Channel:** #launches");
    expect(mediumPreview).toContain("Launch date: November 8, 2030.");

    const hugeBody = `${"A".repeat(1999)}😀${"B".repeat(500)}`;
    const hugePreview = previewFor(
      { description: hugeBody },
      { displayName: "Create issue" },
    );
    expect(hugePreview).toContain("…");
    expect(hugePreview.length).toBeLessThan(2100);
    expect(hugePreview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("preserves redaction in metadata, arrays, and long body text", () => {
    const preview = previewFor(
      {
        apiKey: "***REDACTED***",
        note: "***REDACTED***",
        tags: ["public", "***REDACTED***"],
        body: "Line 1\nSecret value: ***REDACTED***",
      },
      { displayName: "Update record" },
    );

    expect(preview).not.toContain("Api Key");
    expect(preview).not.toContain("***REDACTED***");
    expect(preview).toContain("**Note:** hidden for privacy");
    expect(preview).toContain("**Tags:** public, hidden for privacy");
    expect(preview).toContain("Secret value: hidden for privacy");
  });

  it("keeps destructive warning and falls back cleanly on invalid JSON", () => {
    const destructive = previewFor(
      { channel: "#general" },
      { displayName: "Delete channel", risk: "destructive" },
    );
    expect(destructive).toContain("Delete channel. This can permanently change or remove data.");
    expect(destructive).toContain("**Channel:** #general");

    const invalidJson = previewFor("{truncated...", { displayName: "Send email" });
    expect(invalidJson).toBe("Send email");
  });
});
