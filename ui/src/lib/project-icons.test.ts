import { describe, expect, it } from "vitest";
import { PROJECT_ICON_NAMES } from "@paperclipai/shared";
import { getProjectIcon, PROJECT_ICONS } from "./project-icons";

const LEGACY_PROJECT_ICON_NAMES = [
  "folder",
  "rocket",
  "code",
  "terminal",
  "database",
  "globe",
  "package",
  "boxes",
  "box",
  "layers",
  "briefcase",
  "compass",
  "target",
  "flame",
  "zap",
  "star",
  "bug",
  "wrench",
  "hammer",
  "lightbulb",
  "sparkles",
  "shield",
  "lock",
  "search",
  "cog",
  "brain",
  "cpu",
  "git-branch",
  "file-code",
  "puzzle",
  "gem",
  "atom",
  "heart",
  "mail",
  "message-square",
  "crown",
  "radar",
  "telescope",
  "hexagon",
] as const;

describe("project-icons catalog", () => {
  it("preserves all original project icon keys with folder as the default first entry", () => {
    expect(PROJECT_ICON_NAMES[0]).toBe("folder");
    for (const icon of LEGACY_PROJECT_ICON_NAMES) {
      expect(PROJECT_ICON_NAMES).toContain(icon);
    }
  });

  it("contains a large, deduplicated set of valid Lucide icon components", () => {
    expect(PROJECT_ICON_NAMES.length).toBeGreaterThanOrEqual(300);
    expect(new Set(PROJECT_ICON_NAMES).size).toBe(PROJECT_ICON_NAMES.length);
    expect(Object.keys(PROJECT_ICONS)).toHaveLength(PROJECT_ICON_NAMES.length);

    for (const name of PROJECT_ICON_NAMES) {
      const Icon = PROJECT_ICONS[name];
      expect(Icon, `missing Lucide component for ${name}`).toBeTruthy();
      expect(["function", "object"]).toContain(typeof Icon);
    }
  });

  it("resolves valid icon names and safely falls back to folder for invalid or prototype keys", () => {
    expect(getProjectIcon("megaphone")).toBe(PROJECT_ICONS.megaphone);
    expect(getProjectIcon("piggy-bank")).toBe(PROJECT_ICONS["piggy-bank"]);
    expect(getProjectIcon("flask-conical")).toBe(PROJECT_ICONS["flask-conical"]);
    expect(getProjectIcon("users")).toBe(PROJECT_ICONS.users);

    expect(getProjectIcon(null)).toBe(PROJECT_ICONS.folder);
    expect(getProjectIcon(undefined)).toBe(PROJECT_ICONS.folder);
    expect(getProjectIcon("not-a-real-icon")).toBe(PROJECT_ICONS.folder);
    expect(getProjectIcon("toString")).toBe(PROJECT_ICONS.folder);
    expect(getProjectIcon("__proto__")).toBe(PROJECT_ICONS.folder);
  });
});
