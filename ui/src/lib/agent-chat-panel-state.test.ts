// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { isAccountStorageKey } from "./account-browser-data";
import {
  agentChatPanelScopeKey,
  agentChatPanelStorageKey,
  readAgentChatPanelVisible,
  writeAgentChatPanelVisible,
} from "./agent-chat-panel-state";

describe("agent-chat-panel-state", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("returns null when no state has been saved for a chat", () => {
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBeNull();
  });

  it("persists open and closed states independently per chat, per user, and per company", () => {
    writeAgentChatPanelVisible("company-1", "user-1", "agent-mayer", true, 100);
    writeAgentChatPanelVisible("company-1", "user-1", "agent-codie", false, 200);
    writeAgentChatPanelVisible("company-1", "user-2", "agent-mayer", false, 300);
    writeAgentChatPanelVisible("company-2", "user-1", "agent-mayer", false, 400);

    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBe(true);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-codie")).toBe(false);
    expect(readAgentChatPanelVisible("company-1", "user-2", "agent-mayer")).toBe(false);
    expect(readAgentChatPanelVisible("company-2", "user-1", "agent-mayer")).toBe(false);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-other")).toBeNull();
  });

  it("updates an existing remembered state from open to closed", () => {
    writeAgentChatPanelVisible("company-1", "user-1", "agent-mayer", true, 100);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBe(true);

    writeAgentChatPanelVisible("company-1", "user-1", "agent-mayer", false, 200);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBe(false);
  });

  it("scopes local_trusted (null userId) separately from signed-in users", () => {
    writeAgentChatPanelVisible("company-1", null, "agent-mayer", true, 100);
    expect(readAgentChatPanelVisible("company-1", null, "agent-mayer")).toBe(true);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBeNull();
    expect(agentChatPanelScopeKey("company-1", null, "agent-mayer")).not.toBe(
      agentChatPanelScopeKey("company-1", "user-1", "agent-mayer"),
    );
  });

  it("evicts the oldest entries beyond the per-user/company cap", () => {
    for (let i = 0; i < 105; i += 1) {
      writeAgentChatPanelVisible("company-1", "user-1", `agent-${i}`, i % 2 === 0, i + 1);
    }
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-0")).toBeNull();
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-4")).toBeNull();
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-5")).toBe(false);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-104")).toBe(true);
  });

  it("treats storage keys as account data so sign-out and account switch clear them", () => {
    const key = agentChatPanelStorageKey("company-1", "user-1");
    expect(isAccountStorageKey(key)).toBe(true);
  });

  it("recovers safely from corrupted storage payloads", () => {
    window.localStorage.setItem(agentChatPanelStorageKey("company-1", "user-1"), "{not-valid-json");
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBeNull();

    writeAgentChatPanelVisible("company-1", "user-1", "agent-mayer", true, 100);
    expect(readAgentChatPanelVisible("company-1", "user-1", "agent-mayer")).toBe(true);
  });
});
