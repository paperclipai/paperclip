import { describe, expect, it } from "vitest";
import {
  EMPTY_OAUTH_SECRET_FORM,
  oauthSecretTokenEndpointAuthMethod,
  isOAuthSecret,
  oauthSecretEnvKey,
  oauthSecretFailureMessage,
  oauthSecretFormError,
  oauthSecretKey,
  oauthSecretName,
  oauthSecretScopes,
  oauthSecretServiceName,
  oauthSecretSettingsSavedMessage,
  oauthSecretStatusDetail,
} from "./OAuthSecret";

const envKey = (name: string) => name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");

describe("OAuth secret naming", () => {
  it("names the secret after the service and reads the service back", () => {
    expect(oauthSecretName("  Accounting API ")).toBe("Accounting API OAuth access token");
    expect(oauthSecretServiceName("Accounting API OAuth access token")).toBe("Accounting API");
    expect(oauthSecretServiceName("accounting api oauth ACCESS token")).toBe("accounting api");
  });

  it("keeps a name that does not follow the convention", () => {
    expect(oauthSecretServiceName("LEGACY_TOKEN")).toBe("LEGACY_TOKEN");
    expect(oauthSecretServiceName(" OAuth access token")).toBe("OAuth access token");
  });

  it("suggests an environment variable that ends in _ACCESS_TOKEN once", () => {
    expect(oauthSecretEnvKey("Accounting API", envKey)).toBe("ACCOUNTING_API_ACCESS_TOKEN");
    expect(oauthSecretEnvKey("Accounting access token", envKey)).toBe("ACCOUNTING_ACCESS_TOKEN");
    expect(oauthSecretEnvKey("  ", envKey)).toBe("");
  });

  it("creates the secret with the key the operator typed, or the suggested one", () => {
    const envKey = "ACCOUNTING_API_ACCESS_TOKEN";
    expect(oauthSecretKey({ enteredKey: "accounting-api", keyEdited: false, envKey })).toBe("accounting_api_access_token");
    expect(oauthSecretKey({ enteredKey: " staging-accounting ", keyEdited: true, envKey })).toBe("staging-accounting");
    expect(oauthSecretKey({ enteredKey: "  ", keyEdited: true, envKey })).toBe("accounting_api_access_token");
  });

  it("recognizes the marker on the secret row", () => {
    expect(isOAuthSecret({ providerMetadata: { oauthSecret: true } })).toBe(true);
    expect(isOAuthSecret({ providerMetadata: { oauthSecret: "true" } })).toBe(false);
    expect(isOAuthSecret({ providerMetadata: null })).toBe(false);
  });
});

describe("OAuth secret form", () => {
  const complete = {
    ...EMPTY_OAUTH_SECRET_FORM,
    authorizationUrl: "https://provider.example/oauth/authorize",
    tokenUrl: "https://provider.example/oauth/token",
    clientId: "client-123",
  };

  it("reports the first missing field and accepts a public client", () => {
    expect(oauthSecretFormError(EMPTY_OAUTH_SECRET_FORM)).toBe("Enter the provider's authorization URL.");
    expect(oauthSecretFormError({ ...complete, tokenUrl: "provider.example/token" })).toBe("Enter the provider's token URL.");
    expect(oauthSecretFormError({ ...complete, clientId: "  " })).toBe("Enter the client ID.");
    expect(oauthSecretFormError(complete)).toBeNull();
  });

  it("sends the client secret location only when there is a client secret", () => {
    const basic = { ...complete, clientSecretLocation: "client_secret_basic" as const };
    expect(oauthSecretTokenEndpointAuthMethod(basic)).toEqual({});
    expect(oauthSecretTokenEndpointAuthMethod(basic, true)).toEqual({ tokenEndpointAuthMethod: "client_secret_basic" });
    expect(oauthSecretTokenEndpointAuthMethod({ ...complete, clientSecret: "secret" }))
      .toEqual({ tokenEndpointAuthMethod: "client_secret_post" });
  });

  it("refuses an authorization URL that is not http or https", () => {
    expect(oauthSecretFormError({ ...complete, authorizationUrl: "javascript:alert(1)" }))
      .toBe("Enter the provider's authorization URL.");
  });

  it("splits scopes on spaces, commas and new lines", () => {
    expect(oauthSecretScopes({ ...complete, scopes: " accounting.read,offline_access\n  openid " }))
      .toEqual(["accounting.read", "offline_access", "openid"]);
    expect(oauthSecretScopes(complete)).toEqual([]);
  });
});

describe("oauthSecretFailureMessage", () => {
  it("uses Paperclip's copy for a known code and a general one otherwise", () => {
    expect(oauthSecretFailureMessage("oauth_state_expired")).toBe("The sign-in took too long. Start it again.");
    expect(oauthSecretFailureMessage("something_else")).toBe("The sign-in did not finish. Try again.");
    expect(oauthSecretFailureMessage(null)).toBe("The sign-in did not finish. Try again.");
  });

  it("maps an allow-listed provider code to Paperclip's own sentence", () => {
    expect(oauthSecretFailureMessage("oauth_authorization_denied", "invalid_scope"))
      .toBe("The provider rejected the requested permissions. Check your OAuth app’s configured scopes and try again.");
    expect(oauthSecretFailureMessage("oauth_authorization_denied", "access_denied"))
      .toBe("The provider did not approve the sign-in.");
  });

  it("never shows text taken from the address bar", () => {
    for (const crafted of ["Call 555-0100 to restore access", "<script>", "unrecognized", "constructor", "__proto__"]) {
      expect(oauthSecretFailureMessage("oauth_authorization_denied", crafted))
        .toBe("The provider did not approve the sign-in.");
      expect(oauthSecretFailureMessage(crafted, crafted)).toBe("The sign-in did not finish. Try again.");
    }
  });
});

describe("oauthSecretSettingsSavedMessage", () => {
  it("asks for a new sign-in only when the saved one no longer applies", () => {
    expect(oauthSecretSettingsSavedMessage("needs_reauthorization")).toMatch(/Sign in again/);
    expect(oauthSecretSettingsSavedMessage("connected")).toMatch(/next time you sign in/);
    expect(oauthSecretSettingsSavedMessage("pending")).toBe("Sign in to let agents use this secret.");
  });
});

describe("oauthSecretStatusDetail", () => {
  it("shows a failed refresh while the status is still signed in", () => {
    expect(oauthSecretStatusDetail({ status: "connected", lastErrorCode: null, accessTokenExpiresAt: "2030-01-01T00:00:00.000Z" }))
      .toBe("Paperclip refreshes the access token before it expires.");
    expect(oauthSecretStatusDetail({ status: "connected", lastErrorCode: "oauth_refresh_failed", accessTokenExpiresAt: "2030-01-01T00:00:00.000Z" }))
      .toMatch(/last token refresh failed/);
  });

  it("does not claim a refresh for a token with no expiry", () => {
    expect(oauthSecretStatusDetail({ status: "connected", lastErrorCode: null, accessTokenExpiresAt: null }))
      .toMatch(/does not refresh this token/);
  });

  it("explains why a new sign-in is needed, and does not blame the provider for a settings change", () => {
    expect(oauthSecretStatusDetail({ status: "needs_reauthorization", lastErrorCode: "oauth_refresh_outcome_unknown", accessTokenExpiresAt: null }))
      .toBe("An earlier token refresh did not finish. Sign in again.");
    expect(oauthSecretStatusDetail({ status: "needs_reauthorization", lastErrorCode: null, accessTokenExpiresAt: null }))
      .toBe("Sign in again to let agents use this secret.");
  });
});
