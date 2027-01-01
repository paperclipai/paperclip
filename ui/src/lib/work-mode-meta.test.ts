import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { nextWorkMode, titleForPendingWorkMode, workModeMetaFor, workModeMetaList } from "./work-mode-meta";

const stylesheet = readFileSync(fileURLToPath(new URL("../index.css", import.meta.url)), "utf8");

function cssBlock(selector: string): string {
  const start = stylesheet.indexOf(`\n${selector} {`);
  expect(start, `Missing CSS selector: ${selector}`).toBeGreaterThanOrEqual(0);
  const bodyStart = stylesheet.indexOf("{", start);
  const bodyEnd = stylesheet.indexOf("\n}", bodyStart);
  return stylesheet.slice(bodyStart + 1, bodyEnd);
}

describe("work mode metadata", () => {
  it("orders issue work modes as auto, planning, then ask", () => {
    expect(workModeMetaList().map((mode) => mode.value)).toEqual(["standard", "planning", "ask"]);
    expect(workModeMetaList().map((mode) => mode.label)).toEqual(["Auto mode", "Plan mode", "Ask mode"]);
  });

  it("cycles issue work modes as auto, planning, ask, then auto", () => {
    expect(nextWorkMode("standard")).toBe("planning");
    expect(nextWorkMode("planning")).toBe("ask");
    expect(nextWorkMode("ask")).toBe("standard");
  });

  it("uses graduated tooltip copy", () => {
    expect(titleForPendingWorkMode("standard")).toBe("Auto mode for this submission. Click to change.");
    expect(titleForPendingWorkMode("planning")).toBe("Plan mode is on for this submission. Click to change.");
  });

  it("returns dedicated metadata for skill_test instead of falling back to Auto mode", () => {
    const meta = workModeMetaFor("skill_test");
    expect(meta.value).toBe("skill_test");
    expect(meta.label).toBe("Skill test");
    expect(meta.classes.badge).not.toBe("");
  });

  it("defines semantic review and selected tokens in both base light and dark themes", () => {
    for (const selector of [":root", ".dark"] as const) {
      const block = cssBlock(selector);
      expect(block).toMatch(/^\s*--review:\s*[^;]+;/m);
      expect(block).toMatch(/^\s*--review-surface:\s*[^;]+;/m);
      expect(block).toMatch(/^\s*--selected:\s*[^;]+;/m);
    }
  });
});
