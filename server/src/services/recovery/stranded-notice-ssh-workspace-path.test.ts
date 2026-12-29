import { describe, expect, it } from "vitest";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "./stranded-notice.js";

describe("SSH workspace path configuration notice", () => {
  it("names the SSH workspace folder and the owner's repair instead of a missing secret", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({
      reason: "ssh_workspace_path_unavailable", environmentDriver: "ssh",
    });

    expect(notice).toEqual({
      title: "SSH workspace folder unavailable",
      body: "The agent did not start because the SSH user cannot create or open the remote workspace path set for this agent's SSH environment.",
      nextAction: "Change the SSH environment's remote workspace path to a folder the SSH user can create, "
        + "or give that user access to the configured folder on the host, then press Retry.",
      tone: "danger",
    });
    expect(JSON.stringify(notice)).not.toMatch(/secret/i);
  });
});
