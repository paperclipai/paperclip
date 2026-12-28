import { describe, expect, it } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import {
  MICROSOFT_TEAMS_SETUP_LABELS,
  microsoftTeamsMessagingEndpointSupport,
  microsoftTeamsSetupState,
  validateMicrosoftTeamsClientSecret,
  validateMicrosoftTeamsCredentials,
  validateMicrosoftTeamsUuid,
} from "./setup-state";

function makeEndpoint(overrides: Partial<ChatEndpoint> = {}): ChatEndpoint {
  return {
    id: "endpoint-teams-1",
    companyId: "company-1",
    provider: "microsoft-teams",
    status: "draft",
    assignedAgentId: "agent-1",
    assignedAgentName: "Maya",
    allowUnlinkedPeople: true,
    setup: {
      step: "provider_setup",
      messagingEndpoint:
        "https://paperclip.example.com/api/chat-webhooks/pub-1/microsoft-teams",
    },
    ...overrides,
  };
}

describe("Microsoft Teams setup state & validation", () => {
  const clientUuid = "11111111-2222-4333-8444-555555555555";
  const tenantUuid = "22222222-3333-4444-8555-666666666666";

  it("validates Entra Application and Directory UUIDs and rejects aliases/domains", () => {
    expect(
      validateMicrosoftTeamsUuid(
        clientUuid.toUpperCase(),
        "Application (client) ID",
      ),
    ).toEqual({
      valid: true,
      normalized: clientUuid,
      error: null,
    });

    expect(
      validateMicrosoftTeamsUuid("common", "Directory (tenant) ID").error,
    ).toMatch(/single-tenant Microsoft Entra UUID/);

    expect(
      validateMicrosoftTeamsUuid(
        "contoso.onmicrosoft.com",
        "Directory (tenant) ID",
      ).error,
    ).toMatch(/not a tenant domain name/);

    expect(
      validateMicrosoftTeamsUuid(
        "00000000-0000-0000-0000-000000000000",
        "Application (client) ID",
      ).error,
    ).toMatch(/nil UUID/);
  });

  it("detects Entra Secret ID UUID paste mix-up without ever echoing the pasted value", () => {
    const pastedSecretId = "a9b8c7d6-e5f4-4321-8765-123456789abc";
    const result = validateMicrosoftTeamsClientSecret(pastedSecretId);
    expect(result.valid).toBe(false);
    expect(result.error).toContain("Secret ID");
    expect(result.error).toContain("Value");
    expect(result.error).toContain("Certificates & secrets");
    expect(result.error).not.toContain(pastedSecretId);

    const realSecretValue = "8Q~superSecretEntraClientValue_abc123XYZ";
    expect(validateMicrosoftTeamsClientSecret(realSecretValue)).toEqual({
      valid: true,
      error: null,
    });
  });

  it("warns when Application ID and Tenant ID are identical", () => {
    const validation = validateMicrosoftTeamsCredentials({
      clientId: clientUuid,
      tenantId: clientUuid,
      clientSecret: "8Q~realClientSecretValue_12345",
      credentialsSaved: false,
    });
    expect(validation.canSubmit).toBe(true);
    expect(validation.sameIdWarning).toContain("identical");
  });

  it("checks public HTTPS reachability for Azure Bot messaging endpoints", () => {
    expect(microsoftTeamsMessagingEndpointSupport(null)).toBe("missing_https");
    expect(
      microsoftTeamsMessagingEndpointSupport(
        "http://localhost:3100/api/chat-webhooks/pub/microsoft-teams",
      ),
    ).toBe("missing_https");
    expect(
      microsoftTeamsMessagingEndpointSupport(
        "http://paperclip.example.com/api/chat-webhooks/pub/microsoft-teams",
      ),
    ).toBe("missing_https");
    expect(
      microsoftTeamsMessagingEndpointSupport(
        "https://192.168.1.50/api/chat-webhooks/pub/microsoft-teams",
      ),
    ).toBe("missing_https");
    expect(
      microsoftTeamsMessagingEndpointSupport(
        "https://devbox.local/api/chat-webhooks/pub/microsoft-teams",
      ),
    ).toBe("missing_https");
    expect(
      microsoftTeamsMessagingEndpointSupport(
        "https://paperclip.example.com/api/chat-webhooks/pub/microsoft-teams",
      ),
    ).toBe("supported");
  });

  it("advances cleanly through the 5 stable setup steps and supports reconnect/resume", () => {
    expect(MICROSOFT_TEAMS_SETUP_LABELS).toEqual([
      "Choose agent",
      "Entra & Azure Bot credentials",
      "Install Teams app (.zip)",
      "Connect your Teams account",
      "Try it",
    ]);

    expect(
      microsoftTeamsSetupState({
        endpoint: null,
        repairing: false,
        packageDone: false,
        identityReady: false,
      }),
    ).toMatchObject({ availableStep: 0, defaultStep: 0 });

    const draft = makeEndpoint();
    expect(
      microsoftTeamsSetupState({
        endpoint: draft,
        repairing: false,
        packageDone: false,
        identityReady: false,
      }),
    ).toMatchObject({ availableStep: 1, defaultStep: 1 });

    const configured = makeEndpoint({
      status: "verifying",
      providerAccountId: tenantUuid,
      botExternalId: clientUuid,
      setup: { step: "test", testStartedAt: "2026-12-01T00:00:00.000Z" },
    });
    expect(
      microsoftTeamsSetupState({
        endpoint: configured,
        repairing: false,
        packageDone: false,
        identityReady: false,
      }),
    ).toMatchObject({ availableStep: 3, defaultStep: 2 });

    expect(
      microsoftTeamsSetupState({
        endpoint: configured,
        repairing: false,
        packageDone: true,
        identityReady: false,
      }),
    ).toMatchObject({ availableStep: 3, defaultStep: 3 });

    expect(
      microsoftTeamsSetupState({
        endpoint: configured,
        repairing: false,
        packageDone: true,
        identityReady: true,
      }),
    ).toMatchObject({ availableStep: 4, defaultStep: 4 });

    expect(
      microsoftTeamsSetupState({
        endpoint: configured,
        repairing: true,
        packageDone: true,
        identityReady: true,
      }),
    ).toMatchObject({ availableStep: 1, defaultStep: 1 });
  });
});
