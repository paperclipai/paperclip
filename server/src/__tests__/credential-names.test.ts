import { describe, expect, it } from "vitest";
import { isCredentialNamedKey, isCredentialQueryParameter, redactCredentialQueryParameters } from "../credential-names.js";

describe("credential names", () => {
  it.each([
    "authorization", "x-api-key", "api_key", "apiKey", "X-Paperclip-Claim-Token", "x-paperclip-signature",
    "sec-websocket-key", "keyId", "session_id", "cookie", "clientSecret", "x-openclaw-auth", "code_verifier", "privateKey",
  ])("treats %s as a credential name", (name) => {
    expect(isCredentialNamedKey(name)).toBe(true);
  });

  it.each(["keyword", "monkey", "keep-alive", "content-type", "accept", "x-request-id", "user-agent", "author", "errorCode", "status"])(
    "keeps %s readable", (name) => {
      expect(isCredentialNamedKey(name)).toBe(false);
    },
  );

  it("adds OAuth callback parameters for query strings only", () => {
    for (const name of ["code", "state", "claim_id", "nonce", "code_verifier"]) expect(isCredentialQueryParameter(name)).toBe(true);
    expect(isCredentialNamedKey("code")).toBe(false);
    expect(isCredentialQueryParameter("page")).toBe(false);
  });

  it("redacts credential query values and keeps other parameters", () => {
    expect(redactCredentialQueryParameters(
      "POST https://provider.example.test/token?code_verifier=v-canary&nonce=n-canary&page=2#state=s-canary",
    )).toBe("POST https://provider.example.test/token?code_verifier=[REDACTED]&nonce=[REDACTED]&page=2#state=[REDACTED]");
  });

  it("redacts credential parameters whose names are percent-encoded", () => {
    expect(redactCredentialQueryParameters(
      "https://provider.example/cb?%63ode=opaque-value&page=2&%2563ode=double&acc%65ss_token=t",
    )).toBe(
      "https://provider.example/cb?%63ode=[REDACTED]&page=2&%2563ode=[REDACTED]&acc%65ss_token=[REDACTED]",
    );
    expect(redactCredentialQueryParameters("https://x.example/?%E0%A4%A=1")).toBe("https://x.example/?%E0%A4%A=1");
  });
});
