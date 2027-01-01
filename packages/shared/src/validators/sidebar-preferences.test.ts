import { describe, expect, it } from "vitest";
import {
  capAgentChatPins,
  isSidebarPinKeyForCompany,
  parseAgentChatPinKey,
  pruneStaleAgentChatPins,
  upsertSidebarPinnedNavigationSchema,
} from "./sidebar-preferences.js";

describe("sidebar pin keys", () => {
  it("accepts company-relative routes and this company's records", () => {
    expect(isSidebarPinKeyForCompany("/apps", "company-1")).toBe(true);
    expect(isSidebarPinKeyForCompany("/agents/all", "company-1")).toBe(true);
    expect(isSidebarPinKeyForCompany("agent-chat:company-1:agent-1", "company-1")).toBe(true);
    expect(isSidebarPinKeyForCompany("project:company-1:project-1", "company-1")).toBe(true);
  });

  it("rejects other companies' records, protocol-relative URLs and unknown shapes", () => {
    expect(isSidebarPinKeyForCompany("task:company-2:task-1", "company-1")).toBe(false);
    expect(isSidebarPinKeyForCompany("//evil.example", "company-1")).toBe(false);
    expect(isSidebarPinKeyForCompany("task:company-1:", "company-1")).toBe(false);
    expect(isSidebarPinKeyForCompany("https://example.com", "company-1")).toBe(false);
  });

  it("bounds the saved list", () => {
    expect(upsertSidebarPinnedNavigationSchema.safeParse({ pins: ["/apps"] }).success).toBe(true);
    expect(upsertSidebarPinnedNavigationSchema.safeParse({ pins: [""] }).success).toBe(false);
    expect(upsertSidebarPinnedNavigationSchema.safeParse({ pins: ["x".repeat(513)] }).success).toBe(false);
    expect(upsertSidebarPinnedNavigationSchema.safeParse({ pins: Array.from({ length: 1001 }, (_, i) => `/p${i}`) }).success).toBe(false);
  });

  it("enforces at most 9 pinned agent chats while allowing additional non-agent pins", () => {
    const nineAgents = Array.from({ length: 9 }, (_, i) => `agent-chat:company-1:agent-${i}`);
    const tenAgents = Array.from({ length: 10 }, (_, i) => `agent-chat:company-1:agent-${i}`);

    expect(
      upsertSidebarPinnedNavigationSchema.safeParse({
        pins: [...nineAgents, "/apps", "task:company-1:task-1", "project:company-1:project-1"],
      }).success,
    ).toBe(true);
    expect(
      upsertSidebarPinnedNavigationSchema.safeParse({
        pins: tenAgents,
      }).success,
    ).toBe(false);
    expect(
      upsertSidebarPinnedNavigationSchema.safeParse({
        pins: [...nineAgents, nineAgents[0]!],
      }).success,
    ).toBe(true);
  });

  it("parses agent chat pin keys and prunes stale agent pins while preserving non-agent pins", () => {
    expect(parseAgentChatPinKey("agent-chat:company-1:agent-1")).toEqual({
      companyId: "company-1",
      agentId: "agent-1",
    });
    expect(parseAgentChatPinKey("/apps")).toBeNull();
    expect(parseAgentChatPinKey("task:company-1:task-1")).toBeNull();

    const pruned = pruneStaleAgentChatPins(
      [
        "/apps",
        "agent-chat:company-1:agent-active",
        "agent-chat:company-1:agent-deleted",
        "task:company-1:task-1",
      ],
      new Set(["agent-active"]),
    );
    expect(pruned).toEqual([
      "/apps",
      "agent-chat:company-1:agent-active",
      "task:company-1:task-1",
    ]);

    const capped = capAgentChatPins([
      "/apps",
      ...Array.from({ length: 11 }, (_, i) => `agent-chat:company-1:agent-${i}`),
      "project:company-1:proj-1",
    ]);
    expect(capped).toEqual([
      "/apps",
      ...Array.from({ length: 9 }, (_, i) => `agent-chat:company-1:agent-${i}`),
      "project:company-1:proj-1",
    ]);
  });
});
