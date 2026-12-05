import { describe, expect, it } from "vitest";
import { codexCredentialNeedsRenewal } from "./codex-credential-renewal.js";

const hour = 60 * 60 * 1000;
const now = Date.parse("2026-12-01T12:00:00Z");
const auth = (claims: Record<string, unknown> | string) => JSON.stringify({ tokens: { access_token: typeof claims === "string"
  ? claims
  : ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join("."), refresh_token: "refresh" } });
const seconds = (offset: number) => Math.floor((now + offset) / 1000);

describe("codexCredentialNeedsRenewal", () => {
  it("renews an access token that expires within a day", () => {
    expect(codexCredentialNeedsRenewal(auth({ iat: seconds(-9 * 24 * hour), exp: seconds(23 * hour) }), now)).toBe(true);
    expect(codexCredentialNeedsRenewal(auth({ iat: seconds(-11 * 24 * hour), exp: seconds(-hour) }), now)).toBe(true);
  });

  it("keeps an access token that is valid for more than a day", () => {
    expect(codexCredentialNeedsRenewal(auth({ iat: seconds(-8 * 24 * hour), exp: seconds(25 * hour) }), now)).toBe(false);
    expect(codexCredentialNeedsRenewal(auth({ exp: seconds(3 * 24 * hour) }), now)).toBe(false);
  });

  it("uses half the lifetime of a short-lived access token", () => {
    expect(codexCredentialNeedsRenewal(auth({ iat: seconds(-hour), exp: seconds(3 * hour) }), now)).toBe(false);
    expect(codexCredentialNeedsRenewal(auth({ iat: seconds(-3 * hour), exp: seconds(hour) }), now)).toBe(true);
  });

  it("does not renew a credential without a readable expiry", () => {
    expect(codexCredentialNeedsRenewal(auth("opaque-access"), now)).toBe(false);
    expect(codexCredentialNeedsRenewal(auth({ iat: seconds(-hour) }), now)).toBe(false);
    expect(codexCredentialNeedsRenewal(JSON.stringify({ OPENAI_API_KEY: "key" }), now)).toBe(false);
    expect(codexCredentialNeedsRenewal("not json", now)).toBe(false);
  });
});
