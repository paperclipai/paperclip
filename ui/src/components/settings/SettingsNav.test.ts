import { describe, expect, it } from "vitest";
import { buildSettingsNavGroups, matchesSettingsSearch } from "./SettingsNav";

const everything = () => true;

describe("buildSettingsNavGroups", () => {
  it("groups every settings page under Personal, Agents, Company, Connections, Billing and Data", () => {
    const groups = buildSettingsNavGroups({ showPage: everything, isCloud: false });
    expect(groups.map((group) => group.label)).toEqual(["Personal", "Agents", "Company", "Connections", "Billing", "Data"]);
    const labels = groups.flatMap((group) => group.items.map((item) => item.label));
    for (const label of [
      "Profile", "Appearance", "Shortcuts", "Notifications",
      "AI accounts", "Instructions", "Adapters",
      "General", "Members", "Connections", "Secrets", "Environments", "Access", "Feature flags", "System plugins",
      "Usage", "Export", "Import",
    ]) {
      expect(labels).toContain(label);
    }
    expect(groups.flatMap((group) => group.items).find((item) => item.label === "Feature flags")?.to)
      .toBe("/company/settings/instance/experimental");
  });

  it("drops pages the operator hid, Import on cloud, and keeps plugin pages in Company", () => {
    const groups = buildSettingsNavGroups({
      showPage: (key) => key !== "company.secrets" && key !== "instance.experimental",
      isCloud: true,
      joinRequests: 2,
      pluginSlots: [{ id: "s1", pluginKey: "acme", displayName: "Billing portal", routePath: "billing" }],
    });
    const company = groups.find((group) => group.label === "Company")!;
    const labels = groups.flatMap((group) => group.items.map((item) => item.label));
    expect(labels).not.toContain("Secrets");
    expect(labels).not.toContain("Feature flags");
    expect(company.items.some((item) => item.label === "Billing portal")).toBe(true);
    expect(company.items.find((item) => item.label === "Members")?.badge).toBe(2);
    expect(groups.find((group) => group.label === "Data")!.items.map((item) => item.label)).toEqual(["Export"]);
  });

  it("finds pages by label or by their keywords", () => {
    expect(matchesSettingsSearch({ label: "Feature flags", keywords: "experimental labs" }, "labs")).toBe(true);
    expect(matchesSettingsSearch({ label: "Usage", keywords: "quota" }, "USA")).toBe(true);
    expect(matchesSettingsSearch({ label: "Usage", keywords: "quota" }, "secrets")).toBe(false);
    expect(matchesSettingsSearch({ label: "Usage" }, "  ")).toBe(true);
  });
});
