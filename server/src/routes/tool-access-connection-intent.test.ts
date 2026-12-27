import { describe, expect, it } from "vitest";
import {
  connectionIntentOAuthOutcomeHtml,
  githubInstallationRecovery,
} from "./tool-access.js";

describe("connection intent OAuth callback document", () => {
  it.each(["connected", "declined", "failed"] as const)(
    "posts only the interaction id and %s outcome to the opener",
    (outcome) => {
      const html = connectionIntentOAuthOutcomeHtml({
        interactionId: "interaction-123",
        issueId: "issue-456",
        outcome,
      });

      expect(html).toContain(
        "window.opener.postMessage(message,targetOrigin)",
      );
      expect(html).toContain('"interactionId":"interaction-123"');
      expect(html).toContain(`"outcome":"${outcome}"`);
      expect(html).toContain('"type":"paperclip.connection-intent.oauth"');
      expect(html).not.toMatch(
        /connectionId|authorizationUrl|bearer|token|credential/i,
      );
    },
  );

  it("tells the opener why a failed sign-in failed, using only safe codes", () => {
    const failed = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: null,
      outcome: "failed",
      code: "oauth_state_expired",
    });
    expect(failed).toContain('"code":"oauth_state_expired"');

    const unsafe = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: null,
      outcome: "failed",
      code: "</script><b>",
    });
    expect(unsafe).not.toContain('"code"');

    const connected = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: null,
      outcome: "connected",
      code: "oauth_state_expired",
    });
    expect(connected).not.toContain('"code"');
  });

  it("sends GitHub install links only for a missing GitHub installation", () => {
    const recovery = githubInstallationRecovery("github_installation_required", {
      installationUrl: "https://github.com/apps/paperclip-for-github/installations/new",
      managementUrl: "https://evil.test/settings",
    });
    expect(recovery).toEqual({
      installationUrl: "https://github.com/apps/paperclip-for-github/installations/new",
      managementUrl: null,
    });
    expect(githubInstallationRecovery("oauth_state_expired", { installationUrl: "https://github.com/x" })).toBeNull();

    const html = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: null,
      outcome: "failed",
      code: "github_installation_required",
      recovery,
    });
    expect(html).toContain('"recovery":{"installationUrl":"https://github.com/apps/paperclip-for-github/installations/new","managementUrl":null}');

    const other = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: null,
      outcome: "failed",
      code: "oauth_state_expired",
      recovery,
    });
    expect(other).not.toContain('"recovery"');
  });

  it("can return a localhost callback outcome to the numeric-loopback opener", () => {
    const html = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: "issue-456",
      outcome: "connected",
      openerOrigin: "http://127.0.0.1:3200/apps/connect",
    });

    expect(html).toContain('const targetOrigin="http://127.0.0.1:3200"');
  });

  it("closes the popup when an opener exists and otherwise returns to the same task", () => {
    const html = connectionIntentOAuthOutcomeHtml({
      interactionId: "interaction-123",
      issueId: "issue with/slash",
      outcome: "connected",
    });

    expect(html).toContain("window.close()");
    expect(html).toContain(
      'window.location.replace("/issues/issue%20with%2Fslash")',
    );
  });

  it("escapes script-significant interaction ids", () => {
    const html = connectionIntentOAuthOutcomeHtml({
      interactionId: "</script><script>alert(1)</script>",
      issueId: null,
      outcome: "failed",
    });

    expect(html).not.toContain("</script><script>alert(1)</script>");
    expect(html).toContain("\\u003c/script>");
    expect(html).toContain('window.location.replace("/issues")');
  });
});
