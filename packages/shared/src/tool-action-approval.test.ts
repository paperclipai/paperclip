import { describe, expect, it } from "vitest";
import {
  classifyToolActionRiskTier,
  extractToolActionApprovalMetadata,
  hasRichToolActionInspectorContent,
  humanizeToolActionName,
  isToolGatewayApprovalPayload,
  parseToolSlug,
} from "./tool-action-approval.js";

describe("tool-action-approval helpers", () => {
  it("parses raw mcp app-gallery slugs with UUIDs into human app and action names", () => {
    const parsed = parseToolSlug(
      "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
    );
    expect(parsed.appKey).toBe("plain");
    expect(parsed.appDisplayName).toBe("Plain");
    expect(parsed.actionDisplayName).toBe("Mark thread as done");
  });

  it("classifies reversible, external_public, and destructive risk tiers", () => {
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-plain-1234:markthreadasdone",
      }),
    ).toBe("reversible");

    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-buffer-1234:create_post",
      }),
    ).toBe("external_public");

    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-cloudflare-1234:delete_dns_record",
      }),
    ).toBe("destructive");

    // Never downgrade explicit destructive risk via broad verb heuristics
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-stripe-1234:move_funds",
      }),
    ).toBe("destructive");
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-stripe-1234:close_account",
      }),
    ).toBe("destructive");
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-notion-1234:archive_workspace",
      }),
    ).toBe("destructive");
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-gmail-1234:send_draft",
        actionDisplayName: "Send draft",
      }),
    ).toBe("external_public");
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-gmail-1234:send_email",
      }),
    ).toBe("external_public");
    expect(
      classifyToolActionRiskTier({
        risk: "destructive",
        toolName: "mcp.app-gallery-custom-1234:mystery_operation",
      }),
    ).toBe("destructive");
  });

  it("humanizes bare action slugs even when supplied as displayName", () => {
    expect(
      humanizeToolActionName(
        "mcp.app-gallery-plain-1234:markthreadasdone",
        "markthreadasdone",
      ),
    ).toBe("Mark thread as done");
    expect(
      humanizeToolActionName(
        "mcp.app-gallery-cloudflare-1234:delete_dns_record",
        "delete_dns_record",
      ),
    ).toBe("Delete DNS record");
    expect(
      humanizeToolActionName(
        "mcp.app-gallery-gmail-1234:sendEmail",
        "sendEmail",
      ),
    ).toBe("Send email");
    expect(
      humanizeToolActionName(
        "mcp.app-gallery-plain-1234:markthreadasdone",
        "Mark thread as done",
      ),
    ).toBe("Mark thread as done");
  });

  it("extracts humanized metadata from legacy unhydrated tool_gateway payloads", () => {
    const legacyPayload = {
      title:
        "Approve high-risk tool action: mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
      summary:
        "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone is classified as destructive and requires formal approval before execution.",
      recommendedAction: "Approve only if the reviewed arguments match the intended operation.",
      risks: ["The tool may perform irreversible or externally visible side effects."],
      source: "tool_gateway",
      invocationId: "inv-1",
      actionRequestId: "act-1",
      tool: "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
      risk: "destructive",
      argumentsHash: "abc123",
    };

    expect(isToolGatewayApprovalPayload(legacyPayload)).toBe(true);
    const meta = extractToolActionApprovalMetadata(legacyPayload);
    expect(meta).not.toBeNull();
    expect(meta?.appDisplayName).toBe("Plain");
    expect(meta?.appKey).toBe("plain");
    expect(meta?.actionDisplayName).toBe("Mark thread as done");
    expect(meta?.riskTier).toBe("reversible");
    expect(meta?.rationale).toBeNull();
    expect(meta?.batchKey).toBe("unlinked:plain:markthreadasdone");
  });

  it("detects when rich inspector split view should activate", () => {
    const simple = extractToolActionApprovalMetadata({
      source: "tool_gateway",
      appDisplayName: "Plain",
      appKey: "plain",
      actionDisplayName: "Mark thread as done",
      parameters: [{ label: "Thread", value: "OAuth setup", rawKey: "subject" }],
      tool: "plain:markthreadasdone",
    })!;
    expect(hasRichToolActionInspectorContent(simple)).toBe(false);

    const richOutbound = extractToolActionApprovalMetadata({
      source: "tool_gateway",
      appDisplayName: "Buffer",
      appKey: "buffer",
      actionDisplayName: "Publish post",
      contentPreview: { label: "Post", value: "Paperclip 2.0 is live today!" },
      tool: "buffer:publish_post",
    })!;
    expect(hasRichToolActionInspectorContent(richOutbound)).toBe(true);

    const richDiff = extractToolActionApprovalMetadata({
      source: "tool_gateway",
      appDisplayName: "Cloudflare",
      appKey: "cloudflare",
      actionDisplayName: "Update DNS record",
      diffFields: [{ label: "Content", rawKey: "content", before: "1.1.1.1", after: "2.2.2.2" }],
      tool: "cloudflare:update_dns_record",
    })!;
    expect(hasRichToolActionInspectorContent(richDiff)).toBe(true);
  });
});
