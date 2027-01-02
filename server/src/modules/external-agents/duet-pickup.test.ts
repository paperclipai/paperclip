import { describe, expect, it, vi } from "vitest";
import type { McpPrincipal } from "../../services/public-mcp/oauth.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "./dot.js";
import { duetInstructions } from "./duet.js";

const runId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const principal = { grant: { purpose: "agent", id: "grant", agentId: "agent", companyId: "company" } } as McpPrincipal;

async function pickup(status: string, assignmentStatus?: "offered" | "accepted") {
  const db = {
    select: () => ({ from: () => ({ where: async () => [{ provider: "claude_duet" }] }) }),
  } as unknown as Parameters<typeof createDotRunnerMcpTools>[0];
  const assignment = assignmentStatus ? { id: "assignment", status: assignmentStatus } : null;
  const collect = vi.spyOn(dotRunnerBroker(db), "collectDuetWork").mockResolvedValue({ runId, status, assignment });
  const response = await createDotRunnerMcpTools(db).callTool(principal, "paperclip_duet_pick_up", { runId });
  expect(collect).toHaveBeenCalledWith(principal, runId);
  expect(response).toMatchObject({ result: { runId, status, assignment, instruction: expect.any(String) } });
  return (response.result as { instruction: string }).instruction;
}

describe("Claude Duet pickup guidance", () => {
  it("checks the current assignment before direct pickup and reserves inbox discovery for unspecified runs", () => {
    const [selected, discovery] = duetInstructions.split("paperclip_duet_inbox");
    expect(selected).toMatch(/paperclip_duet_capabilities.*assignment\.runId.*paperclip_duet_read.*paperclip_duet_pick_up/);
    expect(discovery).toContain("pendingPickup.runId");
  });

  it.each(["queued", "running"])("bounds retries for a %s run without a current offer", async status => {
    const instruction = await pickup(status);
    expect(instruction).toMatch(/same runId/i);
    expect(instruction).toMatch(/briefly|seconds/i);
    expect(instruction).toMatch(/stop.*pending/i);
    expect(instruction).toMatch(/refresh.*Paperclip|Paperclip.*refresh/i);
    expect(instruction).toMatch(/do not switch.*start/i);
  });

  it("distinguishes an offer from an assignment already accepted", async () => {
    expect(await pickup("running", "offered")).toMatch(/read.*accept/i);
    const accepted = await pickup("running", "accepted");
    expect(accepted).toMatch(/already accepted/i);
    expect(accepted).toMatch(/do not.*repeat/i);
    expect(accepted).toMatch(/completionInstructions.*paperclip_duet_read/i);
    for (const guidance of [accepted, duetInstructions]) {
      expect(guidance).toMatch(/pending, reserved or admitted.*paperclip_duet_operation_status.*same assignmentId and requestId/i);
      expect(guidance).toContain("retryAfterMs");
    }
  });

  it.each(["failed", "timed_out", "cancelled", "interrupted", "succeeded", "scheduled_retry"])(
    "reports %s without promising a saved result or starting new work", async status => {
      const instruction = await pickup(status);
      expect(instruction).toContain(status.replaceAll("_", " "));
      expect(instruction).toMatch(/stop/i);
      expect(instruction).not.toMatch(/saved task result|accept|check this same runId again/i);
    },
  );
});
