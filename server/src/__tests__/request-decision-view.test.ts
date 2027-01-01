import { describe, expect, it } from "vitest";
import type { RequestDecisionViewInteraction } from "@paperclipai/shared";
import { chatInteractionPresentation } from "../services/chat-interaction-presentation.js";

describe("request_decision_view channel presentation", () => {
  it("renders title, prompt, and clear Paperclip handoff text for chat channels", () => {
    const interaction: RequestDecisionViewInteraction = {
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "22222222-2222-4222-8222-222222222222",
      issueId: "33333333-3333-4333-8333-333333333333",
      kind: "request_decision_view",
      title: "Review Wave 1 launch copy",
      status: "pending",
      continuationPolicy: "wake_assignee",
      resolverPolicy: "human_only",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "requested",
      legacyResolverPolicyAliases: { requested: null, effective: null },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      payload: {
        version: 1,
        prompt: "Approve or request tweaks on the 5 Wave 1 deliverables.",
        html: "<div>Interactive view</div>",
      },
      result: null,
    };

    const presentation = chatInteractionPresentation(interaction);
    expect(presentation.title).toBe("Review Wave 1 launch copy");
    expect(presentation.body).toContain("Approve or request tweaks on the 5 Wave 1 deliverables.");
    expect(presentation.body).toContain("Open the interactive review in Paperclip");
  });
});
