// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { appearanceForPalette, agentAvatarUrl, legacyAgentAppearance } from "@paperclipai/shared";
import { applyMentionChipDecoration, clearMentionChipDecoration, mentionChipInlineStyle, parseMentionChipHref } from "./mention-chips";

const settings = vi.hoisted(() => ({ uiRefresh: false }));
vi.mock("@/lib/ui-refresh", () => settings);

it("keeps the project dot but leaves composer chip colors to the theme", () => {
  const anchor = document.createElement("a");
  const project = { kind: "project", projectId: "spring", color: "#336699" } as const;
  applyMentionChipDecoration(anchor, project);
  expect(anchor.style.getPropertyValue("--paperclip-mention-project-color")).toBe(project.color);
  expect(anchor.style.backgroundColor).toBe("");
  expect(anchor.style.borderColor).toBe("");
  expect(anchor.style.color).toBe("");
  expect(mentionChipInlineStyle(project)?.borderColor).toBe(project.color);
});

describe("agent mention avatars", () => {
  it("leaves an unchanged chip alone during typing", () => {
    const anchor = document.createElement("a");
    const mention = { kind: "agent", agentId: "agent", icon: null } as const;
    const observer = new MutationObserver(() => {});
    observer.observe(anchor, { attributes: true });
    applyMentionChipDecoration(anchor, mention);
    expect(observer.takeRecords().length).toBeGreaterThan(0);
    applyMentionChipDecoration(anchor, { ...mention });
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });

  it("mirrors generated portraits in refreshed mentions and clears the flip for uploads", () => {
    settings.uiRefresh = true;
    try {
      const anchor = document.createElement("a");
      const appearance = appearanceForPalette("electric-grove");
      const mention = { kind: "agent", agentId: "agent", icon: null } as const;
      applyMentionChipDecoration(anchor, { ...mention, appearance });
      expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-image")).toContain("view=portrait");
      expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-transform")).toBe("scaleX(-1)");
      applyMentionChipDecoration(anchor, {
        ...mention, appearance: { ...appearance, customAvatarAssetId: "22222222-2222-4222-8222-222222222222" },
      });
      expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-transform")).toBe("");
    } finally {
      settings.uiRefresh = false;
    }
  });

  it("uses the agent's selected appearance instead of the saved legacy icon", () => {
    const appearance = appearanceForPalette("electric-grove");
    const style = mentionChipInlineStyle({ kind: "agent", agentId: "agent", icon: "code", appearance });
    expect(style).toEqual({ "--paperclip-mention-avatar-image": `url("${agentAvatarUrl(appearance, 16, 2)}")` });
  });

  it("keeps old icon-bearing mentions readable with the agent's stable default avatar", () => {
    const parsed = parseMentionChipHref("agent://agent-old?icon=crown");
    expect(parsed?.kind).toBe("agent");
    expect(mentionChipInlineStyle(parsed!)).toEqual({
      "--paperclip-mention-avatar-image": `url("${agentAvatarUrl(legacyAgentAppearance("agent-old"), 16, 2)}")`,
    });
  });

  it("clears the avatar and any old icon decoration when an anchor stops being a mention", () => {
    const anchor = document.createElement("a");
    anchor.style.setProperty("--paperclip-mention-icon-mask", "old-icon");
    applyMentionChipDecoration(anchor, { kind: "agent", agentId: "agent", icon: "code" });
    expect(anchor.style.getPropertyValue("--paperclip-mention-icon-mask")).toBe("");
    expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-image")).toContain("/api/agent-avatars/");
    clearMentionChipDecoration(anchor);
    expect(anchor.hasAttribute("data-mention-kind")).toBe(false);
    expect(anchor.style.getPropertyValue("--paperclip-mention-avatar-image")).toBe("");
  });
});
