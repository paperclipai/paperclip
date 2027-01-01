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

  it("builds Microsoft Teams direct-message and channel guidance with optional owner preferences", () => {
    const dm = buildChatCommunicationGuidance({
      provider: "microsoft-teams",
      isDirectMessage: true,
      communicationInstructions: "Always link the created Paperclip task.",
    });
    expect(dm).toContain("## Communication in Microsoft Teams");
    expect(dm).toContain("This task began in Microsoft Teams.");
    expect(dm).toContain("This is a direct conversation.");
    expect(dm).toContain("Always link the created Paperclip task.");

    const channel = buildChatCommunicationGuidance({
      provider: "microsoft-teams",
      isDirectMessage: false,
    });
    expect(channel).toContain("## Communication in Microsoft Teams");
    expect(channel).toContain("shared Microsoft Teams channel thread or group chat");
  });

  it("builds Discord direct-message and channel guidance with optional owner preferences", () => {
    const dm = buildChatCommunicationGuidance({
      provider: "discord",
      isDirectMessage: true,
      communicationInstructions: "Keep Discord updates brief and actionable.",
    });
    expect(dm).toContain("## Communication in Discord");
    expect(dm).toContain("This task began in Discord.");
    expect(dm).toContain("This is a direct conversation.");
    expect(dm).toContain("Keep Discord updates brief and actionable.");

    const channel = buildChatCommunicationGuidance({
      provider: "discord",
      isDirectMessage: false,
    });
    expect(channel).toContain("## Communication in Discord");
    expect(channel).toContain("shared Discord channel thread");
  });
});
