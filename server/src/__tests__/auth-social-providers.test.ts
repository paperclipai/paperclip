import { describe, expect, it } from "vitest";
import { resolveGoogleSocialProvider } from "../auth/better-auth.js";
import type { Config } from "../config.js";

function configWith(overrides: Partial<Config>): Config {
  return {
    authSocialGoogleClientId: undefined,
    authSocialGoogleClientSecret: undefined,
    ...overrides,
  } as Config;
}

describe("resolveGoogleSocialProvider", () => {
  it("stays off when neither half of the OAuth pair is configured", () => {
    expect(resolveGoogleSocialProvider(configWith({}))).toBeNull();
  });

  it("stays off when only the client id is configured", () => {
    // A half-configured provider would render a login button that can never
    // finish the handshake, so it must not be offered at all.
    expect(
      resolveGoogleSocialProvider(
        configWith({ authSocialGoogleClientId: "client-id.apps.googleusercontent.com" }),
      ),
    ).toBeNull();
  });

  it("stays off when only the client secret is configured", () => {
    expect(
      resolveGoogleSocialProvider(configWith({ authSocialGoogleClientSecret: "secret" })),
    ).toBeNull();
  });

  it("enables the provider when both halves are present", () => {
    expect(
      resolveGoogleSocialProvider(
        configWith({
          authSocialGoogleClientId: "client-id.apps.googleusercontent.com",
          authSocialGoogleClientSecret: "secret",
        }),
      ),
    ).toEqual({
      clientId: "client-id.apps.googleusercontent.com",
      clientSecret: "secret",
    });
  });

  it("ignores surrounding whitespace in the configured values", () => {
    expect(
      resolveGoogleSocialProvider(
        configWith({
          authSocialGoogleClientId: "  client-id  ",
          authSocialGoogleClientSecret: "  secret  ",
        }),
      ),
    ).toEqual({ clientId: "client-id", clientSecret: "secret" });
  });
});
