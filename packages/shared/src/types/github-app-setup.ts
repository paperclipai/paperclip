import { getConnectableAppDefinition } from "../app-definitions.js";

export type GitHubAppOwner = {
  ownerType: "personal" | "organization";
  ownerLogin?: string;
};
export type GitHubAppRegistrationInput = GitHubAppOwner & { name: string };
/** Redacted transport route; GitHub setup state belongs to the instance. */
export type GitHubAppCloudState = {
  id: string;
  returnOrigin: string;
  expiresAt: string;
  webhookUrl: string;
  callbackUrls: { manifest: string; install: string; oauth: string };
};
export type GitHubVerificationCheckCode =
  | "webhook_pending"
  | "delivery_unverified"
  | "app_identity_mismatch"
  | "installation_missing"
  | "installation_suspended"
  | "permissions_missing"
  | "permissions_required"
  | "no_installation_repositories"
  | "no_enabled_repositories"
  | "repositories_sync_failed"
  | "repositories_inaccessible"
  | "runtime_unsupported"
  | "sandbox_required"
  | "tools_missing";

export type GitHubVerificationCheck = {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
  code?: GitHubVerificationCheckCode;
};

export type GitHubAppWizardState = {
  endpointId: string;
  state:
    | "create"
    | "install"
    | "identity"
    | "verify"
    | "connected"
    | "recovery"
    | "enrollment";
  registration?: {
    registrationUrl: string;
    manifest: Record<string, unknown>;
    expiresAt: string;
  };
  /** Expired, unconsumed Cloud registration; manager must attest no App was created. */
  restartableRegistrationId?: string;
  installationUrl?: string;
  managementUrl?: string;
  identity?: { githubUserId: string; login: string; avatarUrl: string | null };
  identityLinked?: boolean;
  identityMethod?: "dedicated_app" | "existing_connection";
  verification?: {
    ready: boolean;
    checks: GitHubVerificationCheck[];
  };
  runtimeChecks?: GitHubVerificationCheck[];
  message?: string;
};

const GITHUB_INSTALLATION_MANAGEMENT_PATH =
  /^\/(?:settings|organizations\/[A-Za-z0-9-]+?\/settings)\/installations\/[1-9][0-9]*$/;
const GITHUB_APP_SETTINGS_PATH =
  /^\/(?:settings|organizations\/[A-Za-z0-9-]+?\/settings)\/apps\/[A-Za-z0-9-]+$/;
const GITHUB_APP_INSTALL_PATH = /^\/apps\/[a-z0-9-]+\/installations\/new$/;
const GITHUB_NUMERIC_ID = /^[1-9][0-9]{0,19}$/;

export const GITHUB_APP_CREDENTIAL_MINTER = "github_app" as const;

export interface GitHubAppConnectionMetadata {
  appId?: string | null;
  appSlug?: string | null;
  appOwnerLogin?: string | null;
  appOwnerType?: "organization" | "personal" | null;
  appSettingsUrl?: string | null;
  installationId?: string | null;
  installationAccountLogin?: string | null;
  installationAccountType?: "organization" | "personal" | null;
  installationSettingsUrl?: string | null;
  fetchedAt?: string | null;
}

/** True when a tool connection uses the GitHub App bot credential minter. */
export function isGitHubAppConnection(
  connection:
    | {
        id?: string;
        companyId?: string;
        transport?: string | null;
        config?: Record<string, unknown> | null;
        credentialSecretRefs?: readonly unknown[];
      }
    | null
    | undefined,
): boolean {
  if (!connection || connection.transport !== "mcp_remote") return false;
  const config = asRecord(connection.config);
  const slug = trimmedString(config.sourceTemplateKey);
  const methodKey = trimmedString(config.connectionMethodKey);
  if (!slug || !methodKey) return false;
  const method = getConnectableAppDefinition(slug)?.methods.find(
    (candidate) => candidate.key === methodKey,
  );
  return method?.credentialMinter === GITHUB_APP_CREDENTIAL_MINTER;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function trimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numericId(value: unknown): string | null {
  const raw = trimmedString(value);
  return raw && GITHUB_NUMERIC_ID.test(raw) ? raw : null;
}

function safeGitHubPathUrl(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    if (
      url.origin !== "https://github.com" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !pattern.test(url.pathname)
    ) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

export function safeGitHubInstallationManagementUrl(
  value: unknown,
): string | undefined {
  return safeGitHubPathUrl(value, GITHUB_INSTALLATION_MANAGEMENT_PATH);
}

export function safeGitHubAppSettingsUrl(value: unknown): string | undefined {
  return safeGitHubPathUrl(value, GITHUB_APP_SETTINGS_PATH);
}

export function safeGitHubAppInstallUrl(value: unknown): string | undefined {
  return safeGitHubPathUrl(value, GITHUB_APP_INSTALL_PATH);
}

export function safeGitHubAppUrl(value: unknown): string | undefined {
  return (
    safeGitHubInstallationManagementUrl(value) ?? safeGitHubAppInstallUrl(value)
  );
}

export function buildGitHubAppSettingsUrl(input: {
  appSlug?: string | null;
  appOwnerType?: "organization" | "personal" | null;
  appOwnerLogin?: string | null;
}): string | undefined {
  const slug = trimmedString(input.appSlug);
  if (!slug) return undefined;
  if (input.appOwnerType === "organization") {
    const ownerLogin = trimmedString(input.appOwnerLogin);
    if (!ownerLogin) return undefined;
    return safeGitHubAppSettingsUrl(
      `https://github.com/organizations/${encodeURIComponent(ownerLogin)}/settings/apps/${encodeURIComponent(slug)}`,
    );
  }
  if (input.appOwnerType === "personal") {
    return safeGitHubAppSettingsUrl(
      `https://github.com/settings/apps/${encodeURIComponent(slug)}`,
    );
  }
  return undefined;
}

export function buildGitHubInstallationSettingsUrl(input: {
  installationId?: string | null;
  accountType?: "organization" | "personal" | null;
  accountLogin?: string | null;
}): string | undefined {
  const installationId = numericId(input.installationId);
  if (!installationId) return undefined;
  if (input.accountType === "organization") {
    const login = trimmedString(input.accountLogin);
    if (login) {
      const orgUrl = safeGitHubInstallationManagementUrl(
        `https://github.com/organizations/${encodeURIComponent(login)}/settings/installations/${installationId}`,
      );
      if (orgUrl) return orgUrl;
    }
  }
  return safeGitHubInstallationManagementUrl(
    `https://github.com/settings/installations/${installationId}`,
  );
}

/**
 * Resolves the direct GitHub configuration URL for a dedicated GitHub App
 * (`github-app`) tool connection, or `null` when the connection is not a
 * GitHub App connection or has no usable installation/app metadata.
 */
export function gitHubAppConfigureUrl(
  connection:
    | {
        transport?: string | null;
        config?: Record<string, unknown> | null;
      }
    | null
    | undefined,
): string | null {
  if (!isGitHubAppConnection(connection)) return null;
  const config = asRecord(connection?.config);
  const methodConfig = asRecord(config.methodConfig);
  const githubApp = asRecord(config.githubApp);
  const configuredAppId = numericId(methodConfig.appId);
  const metadataAppId = numericId(githubApp.appId);
  const appMetadataMatches =
    !configuredAppId || !metadataAppId || metadataAppId === configuredAppId;

  const pinnedInstallationId = numericId(methodConfig.installationId);
  const metadataInstallationId = appMetadataMatches
    ? numericId(githubApp.installationId)
    : null;
  const installationId = pinnedInstallationId ?? metadataInstallationId;

  const installationMetadataMatches =
    appMetadataMatches &&
    (!pinnedInstallationId ||
      !metadataInstallationId ||
      metadataInstallationId === pinnedInstallationId);

  if (installationMetadataMatches) {
    const explicitInstallationUrl = safeGitHubInstallationManagementUrl(
      githubApp.installationSettingsUrl,
    );
    if (
      explicitInstallationUrl &&
      (!pinnedInstallationId ||
        explicitInstallationUrl.endsWith(`/installations/${pinnedInstallationId}`))
    ) {
      return explicitInstallationUrl;
    }

    const accountType =
      githubApp.installationAccountType === "organization" ||
      githubApp.installationAccountType === "personal"
        ? githubApp.installationAccountType
        : null;
    const accountLogin = trimmedString(githubApp.installationAccountLogin);
    if (installationId && accountType === "organization" && accountLogin) {
      const orgInstallUrl = buildGitHubInstallationSettingsUrl({
        installationId,
        accountType,
        accountLogin,
      });
      if (orgInstallUrl) return orgInstallUrl;
    }
    if (installationId && accountType === "personal") {
      const personalInstallUrl = buildGitHubInstallationSettingsUrl({
        installationId,
        accountType,
      });
      if (personalInstallUrl) return personalInstallUrl;
    }
  }

  if (appMetadataMatches) {
    const explicitAppSettingsUrl = safeGitHubAppSettingsUrl(githubApp.appSettingsUrl);
    if (explicitAppSettingsUrl) return explicitAppSettingsUrl;

    const appOwnerType =
      githubApp.appOwnerType === "organization" || githubApp.appOwnerType === "personal"
        ? githubApp.appOwnerType
        : null;
    const derivedAppSettingsUrl = buildGitHubAppSettingsUrl({
      appSlug: trimmedString(githubApp.appSlug),
      appOwnerType,
      appOwnerLogin: trimmedString(githubApp.appOwnerLogin),
    });
    if (derivedAppSettingsUrl) return derivedAppSettingsUrl;
  }

  if (installationId) {
    return buildGitHubInstallationSettingsUrl({ installationId }) ?? null;
  }

  return null;
}
