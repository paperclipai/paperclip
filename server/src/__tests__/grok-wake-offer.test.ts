import { describe, expect, it, vi } from "vitest";
import { McpOAuthError } from "../services/public-mcp/oauth.js";
import { maybeIncludeGrokWakeOffer } from "../modules/external-agents/grok-wake-offer.js";

describe("maybeIncludeGrokWakeOffer", () => {
  const receipt = { status: "acknowledged", assignmentId: "assignment-1", offerAvailable: true };

  it("returns the offered assignment after the authorized read", async () => {
    const read = vi.fn().mockResolvedValue({ assignmentId: "assignment-1", status: "offered" });

    await expect(maybeIncludeGrokWakeOffer(receipt, true, read)).resolves.toEqual({
      ...receipt,
      assignment: { assignmentId: "assignment-1", status: "offered" },
    });
    expect(read).toHaveBeenCalledWith("assignment-1");
  });

  it("omits an assignment that is no longer offered", async () => {
    const result = await maybeIncludeGrokWakeOffer(receipt, true, async () => ({
      assignmentId: "assignment-1",
      status: "accepted",
    }));

    expect(result).toEqual({ status: "acknowledged", offerAvailable: false });
  });

  it("keeps the acknowledgement successful when authority is lost before the read", async () => {
    const result = await maybeIncludeGrokWakeOffer(receipt, true, async () => {
      throw new McpOAuthError("access_denied", "Assignment authority changed.", 409);
    });

    expect(result).toEqual({ status: "acknowledged", offerAvailable: false });
  });

  it("does not read when the client did not request assignment details", async () => {
    const read = vi.fn();

    await expect(maybeIncludeGrokWakeOffer(receipt, false, read)).resolves.toEqual(receipt);
    expect(read).not.toHaveBeenCalled();
  });
});
