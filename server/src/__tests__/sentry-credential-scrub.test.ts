import { describe, expect, it } from "vitest";
import { enrichServerEvent, scrubSentryText } from "../sentry.js";

describe("Sentry event credential scrubbing", () => {
  it("scrubs credential values from exception messages before send", async () => {
    const event = {
      message: "provider rejected Authorization: Bearer bearer-canary-0123456789abcdef",
      exception: {
        values: [
          { type: "Error", value: "GET https://provider.example.test/cb?code=code-canary&state=state-canary failed" },
          { type: "Error", value: "refresh failed: access_token=token-canary-0123456789abcdef" },
        ],
      },
      request: {
        url: "https://tenant.example.test/api/tools/oauth/callback?code=code-canary",
        query_string: "code=code-canary",
      },
    };
    const sent = await enrichServerEvent(event);
    expect(JSON.stringify(sent)).not.toMatch(/canary/);
    expect(sent.exception.values[0]?.value).toContain("https://provider.example.test/cb?code=[REDACTED]");
    expect(sent.request.url).toBe("https://tenant.example.test/api/tools/oauth/callback");
  });

  it("leaves ordinary error text readable", () => {
    expect(scrubSentryText("Connection refused while loading issue 42")).toBe(
      "Connection refused while loading issue 42",
    );
  });
});
