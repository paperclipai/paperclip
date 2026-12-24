import type { ChatEndpoint } from "@/api/chatEndpoints";

export const MICROSOFT_TEAMS_SETUP_LABELS = [
  "Choose agent",
  "Entra & Azure Bot credentials",
  "Install Teams app (.zip)",
  "Connect your Teams account",
  "Try it",
] as const;

export interface MicrosoftTeamsFieldValidation {
  valid: boolean;
  normalized: string;
  error: string | null;
}

export interface MicrosoftTeamsSecretValidation {
  valid: boolean;
  error: string | null;
}

const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MULTI_TENANT_ALIASES = new Set(["common", "organizations", "consumers"]);
const LOCAL_LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
]);

export function validateMicrosoftTeamsUuid(
  raw: string,
  fieldLabel: string,
): MicrosoftTeamsFieldValidation {
  const value = raw.trim();
  if (!value) return { valid: false, normalized: "", error: null };

  const lower = value.toLowerCase();
  if (MULTI_TENANT_ALIASES.has(lower)) {
    return {
      valid: false,
      normalized: "",
      error: `${fieldLabel} must be your single-tenant Microsoft Entra UUID, not a multi-tenant alias like "${lower}".`,
    };
  }
  if (/^https?:\/\/|^api:\/\//i.test(value)) {
    return {
      valid: false,
      normalized: "",
      error: `Paste only the ${fieldLabel} UUID from Microsoft Entra Overview, not a URL or Application ID URI.`,
    };
  }
  if (/\.onmicrosoft\.com$/i.test(value) || /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) {
    return {
      valid: false,
      normalized: "",
      error: `Paste the canonical ${fieldLabel} UUID from Microsoft Entra Overview, not a tenant domain name.`,
    };
  }
  if (lower === NIL_UUID) {
    return {
      valid: false,
      normalized: "",
      error: `${fieldLabel} cannot be the nil UUID.`,
    };
  }
  if (!CANONICAL_UUID_PATTERN.test(value)) {
    return {
      valid: false,
      normalized: "",
      error: `${fieldLabel} must be a canonical Microsoft Entra UUID (36 characters with hyphens).`,
    };
  }
  return { valid: true, normalized: lower, error: null };
}

/**
 * Local client-secret validation. Detects the #1 Microsoft Entra pitfall —
 * copying the UUID from the "Secret ID" column instead of the secret string
 * from the "Value" column — without EVER echoing the pasted value.
 */
export function validateMicrosoftTeamsClientSecret(
  raw: string,
): MicrosoftTeamsSecretValidation {
  const value = raw.trim();
  if (!value) return { valid: false, error: null };

  if (CANONICAL_UUID_PATTERN.test(value)) {
    return {
      valid: false,
      error:
        "That looks like a Microsoft Entra Secret ID (a UUID), not the client secret itself. In Microsoft Entra · Certificates & secrets · Client secrets, copy the Value column instead of Secret ID.",
    };
  }
  if (/^(xox[a-z]-|xapp-)/i.test(value)) {
    return {
      valid: false,
      error:
        "That looks like a Slack token, not a Microsoft Entra client secret value.",
    };
  }
  if (/^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(value)) {
    return {
      valid: false,
      error:
        "That looks like a Telegram bot token, not a Microsoft Entra client secret value.",
    };
  }
  return { valid: true, error: null };
}

export interface MicrosoftTeamsCredentialsValidation {
  clientId: MicrosoftTeamsFieldValidation;
  tenantId: MicrosoftTeamsFieldValidation;
  clientSecret: MicrosoftTeamsSecretValidation;
  sameIdWarning: string | null;
  hasBlockingError: boolean;
  canSubmit: boolean;
}

export function validateMicrosoftTeamsCredentials(input: {
  clientId: string;
  tenantId: string;
  clientSecret: string;
  credentialsSaved: boolean;
}): MicrosoftTeamsCredentialsValidation {
  const clientId = validateMicrosoftTeamsUuid(
    input.clientId,
    "Application (client) ID",
  );
  const tenantId = validateMicrosoftTeamsUuid(
    input.tenantId,
    "Directory (tenant) ID",
  );
  const clientSecret = validateMicrosoftTeamsClientSecret(input.clientSecret);

  const sameIdWarning =
    clientId.valid &&
    tenantId.valid &&
    clientId.normalized === tenantId.normalized
      ? "Application (client) ID and Directory (tenant) ID are identical. Double-check Microsoft Entra · Overview — these should be two different UUIDs."
      : null;

  const hasBlockingError = Boolean(
    clientId.error || tenantId.error || clientSecret.error,
  );
  const allProvidedAndValid =
    clientId.valid && tenantId.valid && clientSecret.valid;
  const canSubmit =
    !hasBlockingError && (input.credentialsSaved || allProvidedAndValid);

  return {
    clientId,
    tenantId,
    clientSecret,
    sameIdWarning,
    hasBlockingError,
    canSubmit,
  };
}

export function microsoftTeamsMessagingEndpointSupport(
  messagingEndpoint: string | null | undefined,
): "supported" | "missing_https" {
  if (!messagingEndpoint) return "missing_https";
  try {
    const parsed = new URL(messagingEndpoint);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "https:" ||
      !host ||
      LOCAL_LOOPBACK_HOSTS.has(host) ||
      host.endsWith(".localhost")
    ) {
      return "missing_https";
    }
    return "supported";
  } catch {
    return "missing_https";
  }
}

export function microsoftTeamsSetupState(input: {
  endpoint: ChatEndpoint | null;
  repairing: boolean;
  packageDone: boolean;
  identityReady: boolean;
}) {
  const { endpoint, repairing, packageDone, identityReady } = input;
  const complete =
    !repairing &&
    endpoint?.setup?.step === "complete" &&
    endpoint.status === "active";
  const connected =
    !repairing &&
    Boolean(endpoint?.providerAccountId && endpoint?.botExternalId) &&
    (endpoint?.setup?.step === "test" || endpoint?.setup?.step === "complete");
  const webhookVerified = Boolean(endpoint?.setup?.webhookVerifiedAt);

  const availableStep = !endpoint
    ? 0
    : !connected
      ? 1
      : complete || identityReady
        ? 4
        : 3;

  const defaultStep = !endpoint
    ? 0
    : !connected
      ? 1
      : complete
        ? 4
        : !packageDone && !webhookVerified && !identityReady
          ? 2
          : !identityReady
            ? 3
            : 4;

  return {
    labels: [...MICROSOFT_TEAMS_SETUP_LABELS],
    connected,
    complete,
    webhookVerified,
    availableStep,
    defaultStep,
  };
}

function packageStorageKey(companyId: string, endpointId: string): string {
  return `paperclip:teams-package-done:${companyId}:${endpointId}`;
}

export function readMicrosoftTeamsPackageDone(
  companyId: string,
  endpointId: string,
): boolean {
  try {
    return (
      window.localStorage.getItem(packageStorageKey(companyId, endpointId)) ===
      "1"
    );
  } catch {
    return false;
  }
}

export function markMicrosoftTeamsPackageDone(
  companyId: string,
  endpointId: string,
): void {
  try {
    window.localStorage.setItem(packageStorageKey(companyId, endpointId), "1");
  } catch {
    // Ignore storage unavailability in restricted browser contexts.
  }
}
