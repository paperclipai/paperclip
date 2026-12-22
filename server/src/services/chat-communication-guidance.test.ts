import { describe, expect, it } from "vitest";
import { buildChatCommunicationGuidance } from "./chat-communication-guidance.js";

describe("buildChatCommunicationGuidance", () => {
  it("builds Telegram direct-message and group guidance with optional owner preferences", () => {
    const dm = buildChatCommunicationGuidance({
      provider: "telegram",
      isDirectMessage: true,
      communicationInstructions: "Keep replies under 3 bullets.",
    });
    expect(dm).toContain("## Communication in Telegram");
    expect(dm).toContain("This task began in Telegram.");
    expect(dm).toContain("This is a direct conversation.");
    expect(dm).toContain("Keep replies under 3 bullets.");

    const group = buildChatCommunicationGuidance({
      provider: "telegram",
      isDirectMessage: false,
    });
    expect(group).toContain("## Communication in Telegram");
    expect(group).toContain("shared Telegram group or forum topic");
  });
});
