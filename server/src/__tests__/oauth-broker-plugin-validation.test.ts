import { describe, expect, it } from "vitest";
import {
  MAX_OAUTH_HANDOFF_PATH_LENGTH,
  normalizeCredentialsPayload,
  normalizeStartAuthorizationResult,
} from "../services/oauth-broker-plugin-validation.js";
import { GMAIL_CONNECTOR_SCOPES } from "../services/paperclip-cloud-connector.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const BROKER_ORIGIN = "https://broker.example";
const EXPECTED_CREDS = {
  subject: "user-1",
  companyId: COMPANY_ID,
  profile: "gmail.draft" as const,
};

function baseCredentials(overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    accessToken: "access-token-1",
    refreshToken: "refresh-token-1",
    tokenType: "Bearer",
    accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
    refreshTokenExpiresAt: null,
    scopes: [...GMAIL_CONNECTOR_SCOPES],
    subject: "user-1",
    companyId: COMPANY_ID,
    instanceId: "inst-1",
    environment: "production",
    provider: "google",
    profile: "gmail.draft",
    ...overrides,
  };
}

describe("oauth-broker-plugin-validation", () => {
  describe("normalizeCredentialsPayload expiry validation", () => {
    it("accepts valid ISO-8601 timestamps and null for accessTokenExpiresAt and refreshTokenExpiresAt", () => {
      const withIso = normalizeCredentialsPayload(
        baseCredentials({
          accessTokenExpiresAt: "2099-01-01T01:00:00.000Z",
          refreshTokenExpiresAt: "2099-06-01T02:30:00+02:00",
        }),
        EXPECTED_CREDS,
      );
      expect(withIso.accessTokenExpiresAt).toBe("2099-01-01T01:00:00.000Z");
      expect(withIso.refreshTokenExpiresAt).toBe("2099-06-01T00:30:00.000Z");

      const withSecondsOnly = normalizeCredentialsPayload(
        baseCredentials({
          accessTokenExpiresAt: "2099-01-01T01:00:00Z",
          refreshTokenExpiresAt: null,
        }),
        EXPECTED_CREDS,
      );
      expect(withSecondsOnly.accessTokenExpiresAt).toBe("2099-01-01T01:00:00.000Z");
      expect(withSecondsOnly.refreshTokenExpiresAt).toBeNull();

      const withNull = normalizeCredentialsPayload(
        baseCredentials({
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
        }),
        EXPECTED_CREDS,
      );
      expect(withNull.accessTokenExpiresAt).toBeNull();
      expect(withNull.refreshTokenExpiresAt).toBeNull();
    });

    it("rejects empty, whitespace, non-ISO, and unparseable expiry strings with CONNECTOR_BAD_RESPONSE", () => {
      const invalidExpiries: unknown[] = [
        "",
        "   ",
        "not-a-date",
        "2099-01-01",
        "2099-13-45T99:99:99Z",
        " 2099-01-01T01:00:00.000Z ",
        "Fri, 01 Jan 2099 00:00:00 GMT",
        1735689600000,
        undefined,
      ];

      for (const badExpiry of invalidExpiries) {
        expect(
          () => normalizeCredentialsPayload(baseCredentials({ accessTokenExpiresAt: badExpiry }), EXPECTED_CREDS),
          `accessTokenExpiresAt=${JSON.stringify(badExpiry)} must throw CONNECTOR_BAD_RESPONSE`,
        ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));

        expect(
          () => normalizeCredentialsPayload(baseCredentials({ refreshTokenExpiresAt: badExpiry }), EXPECTED_CREDS),
          `refreshTokenExpiresAt=${JSON.stringify(badExpiry)} must throw CONNECTOR_BAD_RESPONSE`,
        ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));
      }
    });
  });

  describe("normalizeStartAuthorizationResult handoff path length alignment", () => {
    it("accepts 256-character handoffPath and reauthPath and rejects 257-character paths with CONNECTOR_BAD_RESPONSE", () => {
      expect(MAX_OAUTH_HANDOFF_PATH_LENGTH).toBe(256);

      const exact256Path = `/${"a".repeat(255)}`;
      const tooLong257Path = `/${"a".repeat(256)}`;
      expect(exact256Path.length).toBe(256);
      expect(tooLong257Path.length).toBe(257);

      const accepted = normalizeStartAuthorizationResult(
        {
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=ok",
          expiresAt: "2099-01-01T00:10:00.000Z",
          handoff: {
            kind: "tenant_background",
            session: "valid_handoff_session_123456",
            handoffPath: exact256Path,
            reauthPath: exact256Path,
          },
        },
        "gmail.draft",
        { brokerOrigin: BROKER_ORIGIN, brokerBaseUrl: BROKER_ORIGIN },
      );
      expect(accepted.handoff).toEqual({
        kind: "tenant_background",
        session: "valid_handoff_session_123456",
        handoffPath: exact256Path,
        reauthPath: exact256Path,
      });

      expect(() =>
        normalizeStartAuthorizationResult(
          {
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=too-long-handoff",
            expiresAt: "2099-01-01T00:10:00.000Z",
            handoff: {
              kind: "tenant_background",
              session: "valid_handoff_session_123456",
              handoffPath: tooLong257Path,
            },
          },
          "gmail.draft",
          { brokerOrigin: BROKER_ORIGIN, brokerBaseUrl: BROKER_ORIGIN },
        ),
      ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));

      expect(() =>
        normalizeStartAuthorizationResult(
          {
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=too-long-reauth",
            expiresAt: "2099-01-01T00:10:00.000Z",
            handoff: {
              kind: "tenant_background",
              session: "valid_handoff_session_123456",
              reauthPath: tooLong257Path,
            },
          },
          "gmail.draft",
          { brokerOrigin: BROKER_ORIGIN, brokerBaseUrl: BROKER_ORIGIN },
        ),
      ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));

      // Dot-segment paths rejected by browser parseHandoff() are also rejected on the server.
      expect(() =>
        normalizeStartAuthorizationResult(
          {
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=dot-seg",
            expiresAt: "2099-01-01T00:10:00.000Z",
            handoff: {
              kind: "tenant_background",
              session: "valid_handoff_session_123456",
              handoffPath: "/cloud/./handoff",
            },
          },
          "gmail.draft",
          { brokerOrigin: BROKER_ORIGIN, brokerBaseUrl: BROKER_ORIGIN },
        ),
      ).toThrow(expect.objectContaining({ code: "CONNECTOR_BAD_RESPONSE" }));
    });
  });
});
