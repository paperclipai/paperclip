import { describe, expect, it } from "vitest";
import { isSidebarPinKeyForCompany, upsertSidebarPinnedNavigationSchema } from "./sidebar-preferences.js";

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
});
