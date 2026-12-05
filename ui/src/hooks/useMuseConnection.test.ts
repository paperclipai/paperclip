import { describe, expect, it } from "vitest";
import { museBinding, museConnection } from "../../storybook/support/external-agent-invite/muse-fixtures";
import { museConnectionState } from "./useMuseConnection";

describe("Muse connection readiness", () => {
  const binding = { ...museBinding, status: "ready" as const, backgroundReplyVerified: true };
  const connection = { ...museConnection, agentLifecycleState: "ready" as const };

  it("keeps historical checks but shows a stale receiver is unavailable for new work", () => {
    expect(museConnectionState({ ...connection, binding: { ...binding, receiverContactStale: true } })).toMatchObject({
      paired: true,
      receiverDetected: true,
      backgroundReplyVerified: true,
      ready: false,
      problem: "receiver_inactive",
    });
    expect(museConnectionState({ ...connection, binding: { ...binding, receiverContactStale: false } }))
      .toMatchObject({ ready: true, problem: undefined });
  });
});
