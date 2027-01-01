import { describe, expect, it, vi } from "vitest";
import {
  buildToolActionApprovalPayload,
  extractStructuredToolActionDetails,
} from "../services/tool-action-preview.js";
import { hydrateToolActionApprovals } from "../services/tool-action-approval-hydration.js";

describe("buildToolActionApprovalPayload", () => {
  it("builds enriched humanized payload with structured parameters, target, and rationale", () => {
    const payload = buildToolActionApprovalPayload({
      tool: {
        name: "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
        displayName: "Mark thread as done",
        risk: "destructive",
        applicationDisplayName: "Plain",
      },
      invocationId: "inv-1",
      actionRequestId: "act-1",
      argumentsHash: "hash-1",
      argumentsSummary: {
        summary: JSON.stringify({
          threadId: "th_01J9ABCDEF123456784K",
          subject: "Cannot connect Slack OAuth workspace",
          customerEmail: "maya@acme.io",
          _reason: "Resolved customer's OAuth redirect mismatch; user confirmed bot is live.",
          threadUrl: "https://app.plain.com/workspace/t/th_01J9ABCDEF123456784K",
        }),
      },
      previewMarkdown: "Mark thread as done",
      issueId: "issue-1",
      issueIdentifier: "PAP-16211",
    });

    expect(payload.appDisplayName).toBe("Plain");
    expect(payload.appKey).toBe("plain");
    expect(payload.actionDisplayName).toBe("Mark thread as done");
    expect(payload.targetLabel).toBe("Cannot connect Slack OAuth workspace");
    expect(payload.targetSecondary).toContain("maya@acme.io");
    expect(payload.targetUrl).toBe("https://app.plain.com/workspace/t/th_01J9ABCDEF123456784K");
    expect(payload.riskTier).toBe("reversible");
    expect(payload.rationale).toBe(
      "Resolved customer's OAuth redirect mismatch; user confirmed bot is live.",
    );
    expect(payload.title).toBe("Mark thread as done: Cannot connect Slack OAuth workspace");
    expect(payload.batchKey).toBe("issue-1:plain:markthreadasdone");
    expect(Array.isArray(payload.parameters)).toBe(true);
    expect((payload.parameters as Array<{ rawKey: string }>).some((p) => p.rawKey === "_reason")).toBe(false);
  });

  it("extracts before/after diff fields and outbound content previews", () => {
    const diffDetails = extractStructuredToolActionDetails({
      argumentsSummary: {
        summary: JSON.stringify({
          domain: "api.paperclip.app",
          before: { content: "10.0.0.1", proxied: false },
          after: { content: "10.0.0.2", proxied: true },
        }),
      },
    });
    expect(diffDetails.targetLabel).toBe("api.paperclip.app");
    expect(diffDetails.diffFields).toEqual([
      { label: "Content", rawKey: "content", before: "10.0.0.1", after: "10.0.0.2" },
      { label: "Proxied", rawKey: "proxied", before: "false", after: "true" },
    ]);

    const outboundDetails = extractStructuredToolActionDetails({
      argumentsSummary: {
        summary: JSON.stringify({
          channel: "@paperclipai",
          text: "Launching redesigned tool-action approvals today with batch review and scannable previews.",
        }),
      },
    });
    expect(outboundDetails.targetLabel).toBe("@paperclipai");
    expect(outboundDetails.contentPreview).toEqual({
      label: "Text",
      value: "Launching redesigned tool-action approvals today with batch review and scannable previews.",
    });
  });
});

describe("hydrateToolActionApprovals", () => {
  it("skips DB queries entirely when no tool_gateway approvals are present", async () => {
    const selectMock = vi.fn();
    const db = { select: selectMock } as any;

    const rows = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        companyId: "22222222-2222-4222-8222-222222222222",
        type: "hire_agent",
        payload: { name: "Builder" },
      },
    ];

    const result = await hydrateToolActionApprovals(db, rows);
    expect(result).toEqual(rows);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("hydrates legacy tool_gateway approvals from tool_action_requests and linked issues in one wave", async () => {
    const companyId = "22222222-2222-4222-8222-222222222222";
    const approvalId = "11111111-1111-4111-8111-111111111111";
    const actionRequestId = "33333333-3333-4333-8333-333333333333";
    const invocationId = "44444444-4444-4444-8444-444444444444";
    const issueId = "55555555-5555-4555-8555-555555555555";

    let selectCallCount = 0;
    const db = {
      select: vi.fn(() => {
        selectCallCount += 1;
        const callIndex = selectCallCount;
        return {
          from: vi.fn(() => {
            if (callIndex === 1) {
              // tool_action_requests leftJoin chain
              return {
                leftJoin: vi.fn(() => ({
                  leftJoin: vi.fn(() => ({
                    leftJoin: vi.fn(() => ({
                      where: vi.fn(async () => [
                        {
                          actionRequestId,
                          companyId,
                          invocationId,
                          issueId,
                          canonicalArgumentsHash: "hash-legacy",
                          canonicalArgumentsSummary: {
                            summary: JSON.stringify({
                              subject: "OAuth callback fails on staging",
                              customerEmail: "ops@example.com",
                              reason: "Confirmed fix with customer",
                            }),
                          },
                          previewMarkdown: "Mark thread as done · **Subject:** OAuth callback fails on staging",
                          toolName:
                            "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
                          riskLevel: "destructive",
                          invocationApplicationKey: "plain",
                          applicationName: "Plain",
                          applicationKey: "plain",
                          catalogTitle: "Mark thread as done",
                        },
                      ]),
                    })),
                  })),
                })),
              };
            }
            // issue_approvals innerJoin issues
            return {
              innerJoin: vi.fn(() => ({
                where: vi.fn(async () => [
                  {
                    approvalId,
                    companyId,
                    issueId,
                    identifier: "PAP-16211",
                    title: "Triage Plain support queue",
                  },
                ]),
              })),
            };
          }),
        };
      }),
    } as any;

    const legacyApproval = {
      id: approvalId,
      companyId,
      type: "request_board_approval",
      payload: {
        title:
          "Approve high-risk tool action: mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
        summary:
          "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone is classified as destructive and requires formal approval before execution.",
        source: "tool_gateway",
        actionRequestId,
        invocationId,
        tool: "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
        risk: "destructive",
        argumentsHash: "hash-legacy",
      },
    };

    const [hydrated] = await hydrateToolActionApprovals(db, [legacyApproval]);
    expect(selectCallCount).toBe(2);
    expect(hydrated?.payload.appDisplayName).toBe("Plain");
    expect(hydrated?.payload.actionDisplayName).toBe("Mark thread as done");
    expect(hydrated?.payload.targetLabel).toBe("OAuth callback fails on staging");
    expect(hydrated?.payload.riskTier).toBe("reversible");
    expect(hydrated?.payload.issueIdentifier).toBe("PAP-16211");
    expect(hydrated?.payload.batchKey).toBe(`${issueId}:plain:markthreadasdone`);
  });
});
