import { createHash } from "node:crypto";
import {
  GITHUB_APP_CREDENTIAL_MINTER,
  buildGitHubAppSettingsUrl,
  buildGitHubInstallationSettingsUrl,
  isGitHubAppConnection,
  safeGitHubInstallationManagementUrl,
  type GitHubAppConnectionMetadata,
  type ToolCredentialSecretRef,
} from "@paperclipai/shared";
import { githubAppJwt } from "../../chat-github-client.js";

/** The `credentialMinter` value GitHub App bot methods declare in their app definition. */
export { GITHUB_APP_CREDENTIAL_MINTER, isGitHubAppConnection };
export const GITHUB_APP_METHOD_KEY = "github-app" as const;

const NUMERIC_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const REPO_FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_MS = 55 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CACHE_ENTRIES = 500;

export type GitHubAppCredentialErrorCode =
  | "github_app_settings_invalid"
  | "github_app_key_invalid"
  | "github_app_not_installed"
  | "github_app_installation_ambiguous"
  | "github_app_token_denied"
  | "github_app_unavailable";

export class GitHubAppCredentialError extends Error {
  constructor(
    readonly code: GitHubAppCredentialErrorCode,
    readonly status: 403 | 422 | 503,
    message: string,
  ) {
    super(message);
    this.name = "GitHubAppCredentialError";
  }
}

export interface GitHubAppConnectionLike {
  id: string;
  companyId?: string;
  transport: string;
  config: Record<string, unknown>;
  credentialSecretRefs?: readonly ToolCredentialSecretRef[];
}

export interface GitHubAppSettings {
  appId: string;
  installationId: string | null;
}

export interface MintedGitHubAppToken {
  token: string;
  expiresAt: string;
  installationId: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export interface GitHubAppConfigTarget {
  appId: string;
  installationId: string | null;
}

export function gitHubAppConfigTarget(
  config: Record<string, unknown>,
): GitHubAppConfigTarget | null {
  const values = asRecord(config.methodConfig);
  const rawAppId = trimmedNonEmpty(values.appId);
  if (!rawAppId || !NUMERIC_ID_PATTERN.test(rawAppId)) return null;
  const rawInstallationId = trimmedNonEmpty(values.installationId);
  if (rawInstallationId && !NUMERIC_ID_PATTERN.test(rawInstallationId)) return null;
  return {
    appId: rawAppId,
    installationId: rawInstallationId,
  };
}

export const GITHUB_APP_METADATA_TTL_MS = 24 * 60 * 60 * 1000;

export function hasFreshGitHubAppMetadata(
  config: Record<string, unknown>,
  target: GitHubAppConfigTarget,
  nowMs: number = Date.now(),
): boolean {
  const cached = asRecord(config.githubApp);
  if (trimmedNonEmpty(cached.appId) !== target.appId) return false;
  if (!trimmedNonEmpty(cached.appSlug)) return false;
  const fetchedAtRaw = trimmedNonEmpty(cached.fetchedAt);
  if (!fetchedAtRaw) return false;
  const fetchedAtMs = Date.parse(fetchedAtRaw);
  if (!Number.isFinite(fetchedAtMs) || nowMs - fetchedAtMs >= GITHUB_APP_METADATA_TTL_MS) {
    return false;
  }
  if (target.installationId) {
    return (
      trimmedNonEmpty(cached.installationId) === target.installationId &&
      Boolean(trimmedNonEmpty(cached.installationSettingsUrl))
    );
  }
  return Boolean(
    trimmedNonEmpty(cached.installationSettingsUrl) ||
      trimmedNonEmpty(cached.appSettingsUrl),
  );
}

export function mergeGitHubAppMetadata(
  existing: Record<string, unknown> | null | undefined,
  incoming: GitHubAppConnectionMetadata,
  target: GitHubAppConfigTarget,
): GitHubAppConnectionMetadata {
  const prev = asRecord(existing);
  const prevAppId = trimmedNonEmpty(prev.appId);
  const prevInstallationId = trimmedNonEmpty(prev.installationId);
  const prevCompatible =
    (!prevAppId || prevAppId === target.appId) &&
    (!target.installationId ||
      !prevInstallationId ||
      prevInstallationId === target.installationId);

  const base: Record<string, unknown> = prevCompatible ? { ...prev } : {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) {
      base[key] = value;
    }
  }
  base.appId = target.appId;
  return base as GitHubAppConnectionMetadata;
}

export function gitHubAppSettings(connection: GitHubAppConnectionLike): GitHubAppSettings {
  const values = asRecord(connection.config.methodConfig);
  const rawAppId = typeof values.appId === "string" ? values.appId.trim() : "";
  if (!NUMERIC_ID_PATTERN.test(rawAppId)) {
    throw new GitHubAppCredentialError(
      "github_app_settings_invalid",
      422,
      "This GitHub App connection is missing a valid numeric App ID. Reconnect GitHub App.",
    );
  }
  const rawInstallationId =
    typeof values.installationId === "string" ? values.installationId.trim() : "";
  if (rawInstallationId && !NUMERIC_ID_PATTERN.test(rawInstallationId)) {
    throw new GitHubAppCredentialError(
      "github_app_settings_invalid",
      422,
      "This GitHub App connection has an invalid Installation ID. Reconnect GitHub App.",
    );
  }
  return {
    appId: rawAppId,
    installationId: rawInstallationId || null,
  };
}

export function normalizeGitHubAppPrivateKey(raw: string): string {
  const trimmed = raw.trim();
  const normalized = (trimmed.includes("\\n") && !trimmed.includes("\n")
    ? trimmed.replace(/\\n/g, "\n")
    : trimmed).trim();
  if (!normalized.includes("-----BEGIN ") || !normalized.includes("PRIVATE KEY-----")) {
    throw new GitHubAppCredentialError(
      "github_app_key_invalid",
      422,
      "The GitHub App private key must be a valid PEM private key.",
    );
  }
  return normalized;
}

export function findGitHubAppPrivateKeyRef(
  refs: readonly ToolCredentialSecretRef[] | undefined,
): ToolCredentialSecretRef | null {
  if (!refs || refs.length === 0) return null;
  return (
    refs.find(
      (ref) =>
        ref.configPath === "credentials.privateKey" ||
        ref.configPath === "privateKey" ||
        ref.configPath.endsWith(".privateKey"),
    ) ?? null
  );
}

function parseRepoFullName(repoFullName: string | null | undefined): { owner: string; repo: string } | null {
  if (!repoFullName) return null;
  const trimmed = repoFullName.trim().replace(/\.git$/i, "");
  if (!REPO_FULL_NAME_PATTERN.test(trimmed)) return null;
  const [owner, repo] = trimmed.split("/");
  if (!owner || !repo) return null;
  return { owner, repo };
}

async function githubAppApiFetch<T>(
  fetchImpl: typeof fetch,
  jwt: string,
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown; signal?: AbortSignal } = {},
): Promise<{ status: number; data: T | null }> {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`https://api.github.com${path}`, {
      method: options.method ?? "GET",
      redirect: "error",
      signal,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "x-github-api-version": "2022-11-28",
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    throw new GitHubAppCredentialError(
      "github_app_unavailable",
      503,
      "GitHub could not be reached to mint an installation token. Retry shortly.",
    );
  }
  let data: T | null = null;
  try {
    data = (await response.json()) as T;
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

interface CachedToken {
  token: string;
  expiresAt: string;
  expiresAtMs: number;
  installationId: string;
}

export interface GitHubAppCredentialMinter {
  mintInstallationToken(input: {
    cacheKey: string;
    appId: string;
    privateKey: string;
    installationId?: string | null;
    repoFullName?: string | null;
    repositoryAdvisoriesRead?: boolean;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<MintedGitHubAppToken>;
  clearCache(): void;
}

export function createGitHubAppCredentialMinter(
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): GitHubAppCredentialMinter {
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedToken>();

  function setCache(key: string, entry: CachedToken) {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, entry);
  }

  return {
    async mintInstallationToken(input) {
      const normalizedKey = normalizeGitHubAppPrivateKey(input.privateKey);
      const keyFingerprint = createHash("sha256").update(normalizedKey).digest("hex").slice(0, 16);
      const parsedRepo = parseRepoFullName(input.repoFullName);
      if (input.repositoryAdvisoriesRead && !parsedRepo) {
        throw new GitHubAppCredentialError("github_app_settings_invalid", 422, "A GitHub repository is required for an advisory read token.");
      }
      const repository = parsedRepo ? `${parsedRepo.owner}/${parsedRepo.repo}`.toLowerCase() : "*";
      const permissions = input.repositoryAdvisoriesRead ? { repository_advisories: "read" } : undefined;
      const permissionScope = permissions ? "repository_advisories:read" : "*";
      const effectiveCacheKey = `${input.cacheKey}:${input.appId}:${keyFingerprint}:${input.installationId ?? "auto"}:${repository}:${permissionScope}`;
      const currentMs = now();
      if (input.forceRefresh) {
        cache.delete(effectiveCacheKey);
      } else {
        const cached = cache.get(effectiveCacheKey);
        if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > currentMs) {
          return {
            token: cached.token,
            expiresAt: cached.expiresAt,
            installationId: cached.installationId,
          };
        }
      }

      let jwt: string;
      try {
        jwt = githubAppJwt(input.appId, normalizedKey, new Date(currentMs));
      } catch {
        throw new GitHubAppCredentialError(
          "github_app_key_invalid",
          422,
          "Could not sign a GitHub App JWT with the configured private key. Check the App ID and PEM key.",
        );
      }

      let resolvedInstallationId = input.installationId?.trim() || null;
      if (!resolvedInstallationId || input.repositoryAdvisoriesRead) {
        if (parsedRepo) {
          const { status, data } = await githubAppApiFetch<{ id?: number; message?: string }>(
            fetchImpl,
            jwt,
            `/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/installation`,
            { signal: input.signal },
          );
          if (status === 404) {
            throw new GitHubAppCredentialError(
              "github_app_not_installed",
              422,
              `The GitHub App is not installed on ${parsedRepo.owner}/${parsedRepo.repo}. Install the App on this repository in GitHub settings.`,
            );
          }
          if (status === 401 || status === 403) {
            throw new GitHubAppCredentialError(
              "github_app_token_denied",
              403,
              "GitHub rejected the GitHub App credentials while looking up the repository installation.",
            );
          }
          if (status < 200 || status >= 300 || typeof data?.id !== "number") {
            throw new GitHubAppCredentialError(
              "github_app_unavailable",
              503,
              "GitHub returned an unexpected response while resolving the repository installation.",
            );
          }
          const repositoryInstallationId = String(data.id);
          if (resolvedInstallationId && repositoryInstallationId !== resolvedInstallationId) {
            throw new GitHubAppCredentialError(
              "github_app_not_installed",
              422,
              `The configured GitHub App installation does not cover ${parsedRepo.owner}/${parsedRepo.repo}.`,
            );
          }
          resolvedInstallationId = repositoryInstallationId;
        } else {
          const { status, data } = await githubAppApiFetch<Array<{ id?: number }>>(
            fetchImpl,
            jwt,
            "/app/installations?per_page=2",
            { signal: input.signal },
          );
          if (status === 401 || status === 403) {
            throw new GitHubAppCredentialError(
              "github_app_token_denied",
              403,
              "GitHub rejected the GitHub App credentials. Check the App ID and private key.",
            );
          }
          if (status < 200 || status >= 300 || !Array.isArray(data)) {
            throw new GitHubAppCredentialError(
              "github_app_unavailable",
              503,
              "GitHub returned an unexpected response while listing GitHub App installations.",
            );
          }
          if (data.length === 0 || typeof data[0]?.id !== "number") {
            throw new GitHubAppCredentialError(
              "github_app_not_installed",
              422,
              "This GitHub App is not installed on any GitHub account or organization yet. Install it on your target repositories in GitHub settings.",
            );
          }
          if (data.length > 1) {
            throw new GitHubAppCredentialError(
              "github_app_installation_ambiguous",
              422,
              "This GitHub App has multiple installations. Set the Installation ID in the GitHub App connection settings.",
            );
          }
          resolvedInstallationId = String(data[0].id);
        }
      }

      const tokenBody = parsedRepo ? { repositories: [parsedRepo.repo], ...(permissions ? { permissions } : {}) } : undefined;
      const { status, data } = await githubAppApiFetch<{
        token?: string;
        expires_at?: string;
        message?: string;
      }>(
        fetchImpl,
        jwt,
        `/app/installations/${encodeURIComponent(resolvedInstallationId)}/access_tokens`,
        {
          method: "POST",
          ...(tokenBody ? { body: tokenBody } : {}),
          signal: input.signal,
        },
      );

      if (status === 404) {
        throw new GitHubAppCredentialError(
          "github_app_not_installed",
          422,
          parsedRepo
            ? `GitHub App installation ${resolvedInstallationId} does not have access to ${parsedRepo.owner}/${parsedRepo.repo}.`
            : `GitHub App installation ${resolvedInstallationId} was not found.`,
        );
      }
      if (status === 401 || status === 403) {
        throw new GitHubAppCredentialError(
          "github_app_token_denied",
          403,
          "GitHub refused to issue an installation token for this GitHub App.",
        );
      }
      if (status === 422) {
        if (input.repositoryAdvisoriesRead) {
          throw new GitHubAppCredentialError(
            "github_app_token_denied",
            422,
            "GitHub refused the advisory read token. Check this installation's repository access and Repository security advisories permission.",
          );
        }
        throw new GitHubAppCredentialError(
          "github_app_not_installed",
          422,
          parsedRepo
            ? `The GitHub App does not have repository access to ${parsedRepo.owner}/${parsedRepo.repo}.`
            : "GitHub rejected the installation token request.",
        );
      }
      if (status < 200 || status >= 300 || typeof data?.token !== "string" || !data.token.trim()) {
        throw new GitHubAppCredentialError(
          "github_app_unavailable",
          503,
          "GitHub returned an incomplete installation token response.",
        );
      }

      const parsedExpiry = data.expires_at ? Date.parse(data.expires_at) : Number.NaN;
      const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : currentMs + DEFAULT_TOKEN_TTL_MS;
      const expiresAt = Number.isFinite(parsedExpiry)
        ? new Date(parsedExpiry).toISOString()
        : new Date(expiresAtMs).toISOString();

      setCache(effectiveCacheKey, {
        token: data.token,
        expiresAt,
        expiresAtMs,
        installationId: resolvedInstallationId,
      });

      return {
        token: data.token,
        expiresAt,
        installationId: resolvedInstallationId,
      };
    },
    clearCache() {
      cache.clear();
    },
  };
}

export const sharedGitHubAppCredentialMinter = createGitHubAppCredentialMinter();

export async function resolveGitHubAppAuthorization(input: {
  minter?: GitHubAppCredentialMinter;
  connection: GitHubAppConnectionLike;
  grant?: { id: string; credentialSecretRefs?: readonly ToolCredentialSecretRef[] } | null;
  readRef: (ref: ToolCredentialSecretRef) => Promise<string>;
  repoFullName?: string | null;
  repositoryAdvisoriesRead?: boolean;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<MintedGitHubAppToken & { headers: Record<string, string> }> {
  const settings = gitHubAppSettings(input.connection);
  const keyRef =
    findGitHubAppPrivateKeyRef(input.grant?.credentialSecretRefs) ??
    findGitHubAppPrivateKeyRef(input.connection.credentialSecretRefs);
  if (!keyRef) {
    throw new GitHubAppCredentialError(
      "github_app_key_invalid",
      422,
      "This GitHub App connection is missing its private key. Reconnect GitHub App.",
    );
  }
  const privateKey = await input.readRef(keyRef);
  const minter = input.minter ?? sharedGitHubAppCredentialMinter;
  const minted = await minter.mintInstallationToken({
    cacheKey: `${input.connection.companyId ?? ""}:${input.connection.id}:${input.grant?.id ?? "connection"}`,
    appId: settings.appId,
    privateKey,
    installationId: settings.installationId,
    repoFullName: input.repoFullName,
    repositoryAdvisoriesRead: input.repositoryAdvisoriesRead,
    forceRefresh: input.forceRefresh,
    signal: input.signal,
  });
  return {
    ...minted,
    headers: { Authorization: `Bearer ${minted.token}` },
  };
}

function normalizeGitHubAccountType(
  raw: unknown,
): "organization" | "personal" | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "organization") return "organization";
  if (lower === "user" || lower === "personal") return "personal";
  return null;
}

function trimmedNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

interface GitHubAppInfoResponse {
  slug?: string;
  owner?: { login?: string; type?: string };
}

interface GitHubInstallationInfoResponse {
  id?: number;
  app_slug?: string;
  html_url?: string;
  target_type?: string;
  account?: { login?: string; type?: string };
}

/**
 * Best-effort fetch of non-secret GitHub App and installation metadata
 * (`slug`, owner/account login & type, and GitHub settings URLs) using the
 * App JWT. Never throws on API/network failures so it can safely enrich
 * connections during connect and health checks.
 */
export async function fetchGitHubAppMetadata(input: {
  appId: string;
  privateKey: string;
  installationId?: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<GitHubAppConnectionMetadata | null> {
  const fetchImpl: typeof fetch =
    input.fetchImpl ?? ((target, init) => globalThis.fetch(target, init));
  const now = input.now ?? Date.now;

  let jwt: string;
  try {
    const normalizedKey = normalizeGitHubAppPrivateKey(input.privateKey);
    jwt = githubAppJwt(input.appId, normalizedKey, new Date(now()));
  } catch {
    return null;
  }

  const pinnedInstallationId = trimmedNonEmpty(input.installationId);
  const [appResult, installationResult] = await Promise.allSettled([
    githubAppApiFetch<GitHubAppInfoResponse>(fetchImpl, jwt, "/app", {
      signal: input.signal,
    }),
    pinnedInstallationId
      ? githubAppApiFetch<GitHubInstallationInfoResponse>(
          fetchImpl,
          jwt,
          `/app/installations/${encodeURIComponent(pinnedInstallationId)}`,
          { signal: input.signal },
        )
      : githubAppApiFetch<GitHubInstallationInfoResponse[]>(
          fetchImpl,
          jwt,
          "/app/installations?per_page=2",
          { signal: input.signal },
        ),
  ]);

  const appData =
    appResult.status === "fulfilled" &&
    appResult.value.status >= 200 &&
    appResult.value.status < 300
      ? appResult.value.data
      : null;

  let installationData: GitHubInstallationInfoResponse | null = null;
  if (
    installationResult.status === "fulfilled" &&
    installationResult.value.status >= 200 &&
    installationResult.value.status < 300
  ) {
    const raw = installationResult.value.data;
    if (Array.isArray(raw)) {
      if (raw.length === 1 && typeof raw[0]?.id === "number") {
        installationData = raw[0];
      }
    } else if (raw && typeof raw === "object") {
      installationData = raw;
    }
  }

  if (!appData && !installationData) {
    return null;
  }

  const metadata: GitHubAppConnectionMetadata = {
    appId: input.appId.trim(),
    fetchedAt: new Date(now()).toISOString(),
  };

  if (appData) {
    const appSlug =
      trimmedNonEmpty(appData.slug) ?? trimmedNonEmpty(installationData?.app_slug);
    const appOwnerLogin = trimmedNonEmpty(appData.owner?.login);
    const appOwnerType = normalizeGitHubAccountType(appData.owner?.type);
    metadata.appSlug = appSlug;
    metadata.appOwnerLogin = appOwnerLogin;
    metadata.appOwnerType = appOwnerType;
    metadata.appSettingsUrl =
      buildGitHubAppSettingsUrl({ appSlug, appOwnerType, appOwnerLogin }) ?? null;
  } else if (trimmedNonEmpty(installationData?.app_slug)) {
    metadata.appSlug = trimmedNonEmpty(installationData?.app_slug);
  }

  if (installationData) {
    const resolvedInstallationId =
      typeof installationData.id === "number" &&
      Number.isInteger(installationData.id) &&
      installationData.id > 0
        ? String(installationData.id)
        : pinnedInstallationId;
    const installationAccountLogin = trimmedNonEmpty(installationData.account?.login);
    const installationAccountType = normalizeGitHubAccountType(
      installationData.account?.type ?? installationData.target_type,
    );
    metadata.installationId = resolvedInstallationId;
    metadata.installationAccountLogin = installationAccountLogin;
    metadata.installationAccountType = installationAccountType;
    metadata.installationSettingsUrl =
      safeGitHubInstallationManagementUrl(installationData.html_url) ??
      (resolvedInstallationId
        ? buildGitHubInstallationSettingsUrl({
            installationId: resolvedInstallationId,
            accountType: installationAccountType,
            accountLogin: installationAccountLogin,
          }) ?? null
        : null);
  }

  return metadata;
}

export async function resolveGitHubAppMetadata(input: {
  connection: GitHubAppConnectionLike;
  grant?: { id: string; credentialSecretRefs?: readonly ToolCredentialSecretRef[] } | null;
  readRef: (ref: ToolCredentialSecretRef) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<GitHubAppConnectionMetadata | null> {
  if (!isGitHubAppConnection(input.connection)) return null;
  let settings: GitHubAppSettings;
  try {
    settings = gitHubAppSettings(input.connection);
  } catch {
    return null;
  }
  const keyRef =
    findGitHubAppPrivateKeyRef(input.grant?.credentialSecretRefs) ??
    findGitHubAppPrivateKeyRef(input.connection.credentialSecretRefs);
  if (!keyRef) return null;
  let privateKey: string;
  try {
    privateKey = await input.readRef(keyRef);
  } catch {
    return null;
  }
  return fetchGitHubAppMetadata({
    appId: settings.appId,
    privateKey,
    installationId: settings.installationId,
    fetchImpl: input.fetchImpl,
    now: input.now,
    signal: input.signal,
  });
}
