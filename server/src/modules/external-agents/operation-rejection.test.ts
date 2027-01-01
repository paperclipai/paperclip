import { describe, expect, it } from "vitest";
import { operationRejectionMessage } from "./operation-rejection.js";

const generic = "Runner rejected this operation; inspect the assignment and arguments before proceeding.";
const finish = (args: unknown) =>
  operationRejectionMessage({ action: "tool", input: { name: "paperclip_finish", arguments: args } });

describe("external runner rejection receipts", () => {
  const report = { summary: "private text", evidence: [], verification: [], completionClaim: {} };

  it("names missing report fields without reflecting submitted values or unknown keys", () => {
    const message = finish({ ...report, privateKey: "private value" });
    expect(message).toContain("reportedWorkDisposition");
    expect(message).not.toContain("private");
    expect(message).not.toContain("summary");
    expect(finish({})).toContain("verification");
  });

  it("does not diagnose value errors or unrelated commands as missing fields", () => {
    expect(finish({ ...report, reportedWorkDisposition: null })).toBe(generic);
    expect(finish({ ...report, reportedWorkDisposition: "done" })).toBe(generic);
    expect(finish([])).toBe(generic);
    expect(finish(null)).toBe(generic);
    expect(operationRejectionMessage({ action: "finish", input: { name: "paperclip_finish" } })).toBe(generic);
    expect(operationRejectionMessage({ action: "tool", input: { name: "other", arguments: {} } })).toBe(generic);
  });
});
