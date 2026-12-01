import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const root = mkdtempSync(path.join(os.tmpdir(), "company-instructions-"));
vi.mock("../home-paths.js", () => ({ resolvePaperclipInstanceRoot: () => root }));

const {
  ADHD_MODE_RULES,
  composeCompanyInstructionsLayer,
  readCompanyInstructions,
  updateCompanyInstructions,
  withCompanyInstructions,
} = await import("../services/company-instructions.js");

const companyId = "d633dd02-aa28-4c96-88f0-a55686ef1db4";

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("company instructions", () => {
  it("is empty until set, and leaves an agent's entry untouched", async () => {
    expect(await readCompanyInstructions(companyId)).toMatchObject({ instructions: "", adhdMode: false, updatedAt: null });
    expect(await withCompanyInstructions(companyId, "# Agent\n")).toBe("# Agent\n");
  });

  it("puts the company text ahead of the agent's own instructions", async () => {
    await updateCompanyInstructions(companyId, { instructions: "  - Never force-push.\r\n" }, "user-1");
    const entry = await withCompanyInstructions(companyId, "# Growth Lead\n\nDo growth.\n");
    expect(entry.indexOf("- Never force-push.")).toBeGreaterThan(-1);
    expect(entry.indexOf("- Never force-push.")).toBeLessThan(entry.indexOf("# Growth Lead"));
    expect(entry.endsWith("# Growth Lead\n\nDo growth.\n")).toBe(true);
  });

  it("adds the ADHD rules when ADHD mode is on, and keeps the earlier version", async () => {
    const { previous, next } = await updateCompanyInstructions(companyId, { adhdMode: true }, "user-1");
    expect(previous.adhdMode).toBe(false);
    expect(next.instructions).toBe("- Never force-push.");
    const layer = composeCompanyInstructionsLayer(next);
    for (const rule of ADHD_MODE_RULES) expect(layer).toContain(rule);
    expect(readdirSync(path.join(root, "company-instructions", companyId, "history")).length).toBe(1);
  });

  it("produces nothing once cleared", async () => {
    await updateCompanyInstructions(companyId, { instructions: "", adhdMode: false }, "user-1");
    expect(await withCompanyInstructions(companyId, "x")).toBe("x");
  });

  it("rejects a company id that could escape its folder", async () => {
    await expect(readCompanyInstructions("../../etc")).rejects.toThrow("invalid company id");
  });
});
