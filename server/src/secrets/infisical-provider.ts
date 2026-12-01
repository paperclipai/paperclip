import { createHash } from "node:crypto";
import { unprocessable } from "../errors.js";
import type {
  PreparedSecretVersion,
  RemoteSecretListResult,
  SecretProviderClientErrorCode,
  SecretProviderHealthCheck,
  SecretProviderModule,
  SecretProviderVaultRuntimeConfig,
  SecretProviderWriteContext,
  StoredSecretVersionMaterial,
} from "./types.js";
import { SecretProviderClientError } from "./types.js";

/**
 * Infisical secret provider.
 *
 * Infisical is the source of truth. A Paperclip secret stores only a reference
 * (project, environment, secret path, key name); the value is read from
 * Infisical at use time, cached in memory for a short TTL, and never persisted
 * or logged. Auth is Universal Auth with a Machine Identity whose client ID and
 * secret come from the server environment.
 *
 * Writes are refused unless INFISICAL_ALLOW_WRITE=true.
 */

const INFISICAL_SCHEME = "infisical_v1";
const REF_PREFIX = "infisical://";
const DEFAULT_SITE_URL = "https://app.infisical.com";
const DEFAULT_ENVIRONMENT = "prod";
const DEFAULT_SECRET_PATH = "/";
const REQUEST_TIMEOUT_MS = 15_000;
const VALUE_CACHE_TTL_MS = 5 * 60_000;
/** Refresh the access token this long before Infisical says it expires. */
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const DEFAULT_PAGE_SIZE = 50;

export const INFISICAL_READ_ONLY_MESSAGE =
  "Add or change this secret in Infisical; Paperclip reads it from there.";

export const INFISICAL_SETUP_STEPS = [
  "In Infisical, create a Machine Identity with Universal Auth and read access to the project and environment.",
  "Put the five INFISICAL_* values in the Paperclip instance .env: INFISICAL_SITE_URL, INFISICAL_CLIENT_ID, INFISICAL_CLIENT_SECRET, INFISICAL_PROJECT_ID, INFISICAL_ENVIRONMENT.",
  "Restart Paperclip.",
] as const;

type Env = Record<string, string | undefined>;

export interface InfisicalEnvConfig {
  siteUrl: string;
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: string;
  allowWrite: boolean;
}

export interface InfisicalSecretRef {
  projectId: string;
  environment: string;
  /** Folder path, always starting with "/" and without a trailing slash (except root). */
  secretPath: string;
  key: string;
}

interface InfisicalMaterial extends StoredSecretVersionMaterial {
  scheme: typeof INFISICAL_SCHEME;
  source: "external_reference" | "managed";
  projectId: string;
  environment: string;
  secretPath: string;
  key: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function trimmed(value: string | undefined | null): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sha256Hex(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeSecretPath(path: string | null | undefined): string {
  const raw = trimmed(path) ?? DEFAULT_SECRET_PATH;
  const segments = raw.split("/").map((segment) => segment.trim()).filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw unprocessable("Infisical secret path cannot contain . or .. segments");
  }
  return `/${segments.join("/")}`;
}

function readinessFromEnv(env: Env) {
  const missing: string[] = [];
  if (!trimmed(env.INFISICAL_CLIENT_ID)) missing.push("INFISICAL_CLIENT_ID");
  if (!trimmed(env.INFISICAL_CLIENT_SECRET)) missing.push("INFISICAL_CLIENT_SECRET");
  if (!trimmed(env.INFISICAL_PROJECT_ID)) missing.push("INFISICAL_PROJECT_ID");
  return missing;
}

function writesAllowed(env: Env) {
  return trimmed(env.INFISICAL_ALLOW_WRITE)?.toLowerCase() === "true";
}

export function loadInfisicalEnvConfig(env: Env = process.env): InfisicalEnvConfig {
  const missing = readinessFromEnv(env);
  if (missing.length > 0) {
    throw unprocessable(`Infisical is not set up: missing ${missing.join(", ")}`);
  }
  let siteUrl = trimmed(env.INFISICAL_SITE_URL) ?? DEFAULT_SITE_URL;
  try {
    const parsed = new URL(siteUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("bad protocol");
    siteUrl = parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    throw unprocessable("INFISICAL_SITE_URL must be an http(s) URL");
  }
  return {
    siteUrl,
    clientId: trimmed(env.INFISICAL_CLIENT_ID)!,
    clientSecret: trimmed(env.INFISICAL_CLIENT_SECRET)!,
    projectId: trimmed(env.INFISICAL_PROJECT_ID)!,
    environment: trimmed(env.INFISICAL_ENVIRONMENT) ?? DEFAULT_ENVIRONMENT,
    allowWrite: writesAllowed(env),
  };
}

/** Project/environment/path defaults for a vault: env first, then non-secret vault overrides. */
function scopeDefaults(config: InfisicalEnvConfig, providerConfig?: SecretProviderVaultRuntimeConfig | null) {
  if (providerConfig) {
    if (providerConfig.provider !== "infisical") {
      throw unprocessable("Infisical provider received a mismatched provider vault");
    }
    if (providerConfig.status === "disabled") throw unprocessable("Infisical provider vault is disabled");
  }
  const vault = providerConfig?.config ?? {};
  return {
    projectId: trimmed(vault.projectId as string | undefined) ?? config.projectId,
    environment: trimmed(vault.environment as string | undefined) ?? config.environment,
    secretPath: normalizeSecretPath(vault.secretPath as string | undefined),
  };
}

export function formatInfisicalRef(ref: InfisicalSecretRef): string {
  const path = ref.secretPath === "/" ? "" : ref.secretPath;
  return `${REF_PREFIX}${ref.projectId}/${ref.environment}${path}/${ref.key}`;
}

/** The "<path>/<KEY>" label shown in the UI, e.g. "/finance/MERCURY_API_TOKEN". */
export function infisicalDisplayPath(ref: Pick<InfisicalSecretRef, "secretPath" | "key">): string {
  return `${ref.secretPath === "/" ? "" : ref.secretPath}/${ref.key}`;
}

const KEY_RE = /^[A-Za-z0-9_.-]+$/;
const SLUG_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Parses a reference. Accepts the canonical "infisical://<project>/<env>/<path...>/<KEY>",
 * or a short "/<path...>/<KEY>" / "<KEY>" that is filled from the vault defaults.
 */
export function parseInfisicalRef(
  externalRef: string,
  defaults: { projectId: string; environment: string; secretPath: string },
): InfisicalSecretRef {
  const raw = externalRef.trim();
  if (!raw) throw unprocessable("Infisical reference is empty");
  let projectId = defaults.projectId;
  let environment = defaults.environment;
  let rest: string[];
  if (raw.startsWith(REF_PREFIX)) {
    const parts = raw.slice(REF_PREFIX.length).split("/").filter(Boolean);
    if (parts.length < 3) {
      throw unprocessable("Infisical reference must look like infisical://<project>/<environment>/<path>/<KEY>");
    }
    projectId = parts[0]!;
    environment = parts[1]!;
    rest = parts.slice(2);
  } else if (raw.startsWith("/")) {
    rest = raw.split("/").filter(Boolean);
  } else {
    rest = [...defaults.secretPath.split("/").filter(Boolean), raw];
  }
  const key = rest.at(-1) ?? "";
  if (!SLUG_RE.test(projectId) || !SLUG_RE.test(environment)) {
    throw unprocessable("Infisical reference has an invalid project or environment");
  }
  if (!KEY_RE.test(key)) throw unprocessable("Infisical reference has an invalid key name");
  return {
    projectId,
    environment,
    secretPath: normalizeSecretPath(`/${rest.slice(0, -1).join("/")}`),
    key,
  };
}

function materialFor(ref: InfisicalSecretRef, source: InfisicalMaterial["source"]): InfisicalMaterial {
  return {
    scheme: INFISICAL_SCHEME,
    source,
    projectId: ref.projectId,
    environment: ref.environment,
    secretPath: ref.secretPath,
    key: ref.key,
  };
}

function asInfisicalMaterial(value: StoredSecretVersionMaterial): InfisicalMaterial {
  if (
    value &&
    value.scheme === INFISICAL_SCHEME &&
    typeof value.projectId === "string" &&
    typeof value.environment === "string" &&
    typeof value.secretPath === "string" &&
    typeof value.key === "string"
  ) {
    return value as InfisicalMaterial;
  }
  throw unprocessable("Invalid Infisical secret material");
}

function referenceVersion(ref: InfisicalSecretRef, source: InfisicalMaterial["source"]): PreparedSecretVersion {
  const externalRef = formatInfisicalRef(ref);
  // Fingerprint the reference, not the value: Paperclip never sees a linked value at link time.
  const fingerprint = sha256Hex(`${INFISICAL_SCHEME}:${externalRef}`);
  return {
    material: materialFor(ref, source),
    valueSha256: fingerprint,
    fingerprintSha256: fingerprint,
    externalRef,
    providerVersionRef: null,
  };
}

function classifyStatus(status: number): SecretProviderClientErrorCode {
  if (status === 401 || status === 403) return "access_denied";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "throttled";
  if (status === 400 || status === 422) return "invalid_request";
  if (status >= 500) return "provider_unavailable";
  return "provider_error";
}

function safeMessage(code: SecretProviderClientErrorCode): string {
  switch (code) {
    case "access_denied":
      return "Infisical denied the request. Check that the Machine Identity can read this project and environment.";
    case "not_found":
      return "Infisical could not find this secret. Check the project, environment, path and key name.";
    case "conflict":
      return "Infisical reported that this secret already exists.";
    case "throttled":
      return "Infisical rate-limited the request. Wait and try again.";
    case "invalid_request":
      return "Infisical rejected the request.";
    case "provider_unavailable":
      return "Infisical is unavailable right now.";
    default:
      return "Infisical request failed.";
  }
}

/**
 * Errors carry only the HTTP status and operation. Response bodies are never
 * copied into errors: some Infisical responses include secret values.
 */
function providerError(operation: string, status: number | null, cause?: unknown): SecretProviderClientError {
  const code = status === null ? "provider_unavailable" : classifyStatus(status);
  return new SecretProviderClientError({
    code,
    provider: "infisical",
    operation,
    message: safeMessage(code),
    rawMessage: status === null ? "network error" : `HTTP ${status}`,
    // Keep the network cause only when it is not a response (no body to leak).
    cause: status === null && cause instanceof Error ? new Error(cause.name) : undefined,
  });
}

interface CachedToken {
  key: string;
  accessToken: string;
  expiresAt: number;
}

interface CachedValue {
  value: string;
  expiresAt: number;
}

export interface InfisicalProviderOptions {
  fetch?: FetchLike;
  env?: Env;
  now?: () => number;
  valueTtlMs?: number;
}

export interface InfisicalSecretProviderModule extends SecretProviderModule {
  /** Drops cached values (all, or one reference) and the access token so the next read refetches. */
  clearCache(input?: { externalRef?: string | null; includeToken?: boolean }): void;
}

export function createInfisicalProvider(options: InfisicalProviderOptions = {}): InfisicalSecretProviderModule {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const env = () => options.env ?? process.env;
  const now = options.now ?? Date.now;
  const valueTtlMs = options.valueTtlMs ?? VALUE_CACHE_TTL_MS;

  let token: CachedToken | null = null;
  let pendingLogin: Promise<string> | null = null;
  const values = new Map<string, CachedValue>();

  function loadConfig() {
    return loadInfisicalEnvConfig(env());
  }

  function credentialKey(config: InfisicalEnvConfig) {
    // Hash so the cache key never holds the client secret in clear.
    return sha256Hex(`${config.siteUrl}\0${config.clientId}\0${config.clientSecret}`);
  }

  async function login(config: InfisicalEnvConfig): Promise<string> {
    const key = credentialKey(config);
    if (token && token.key === key && token.expiresAt > now()) return token.accessToken;
    if (pendingLogin) return pendingLogin;
    pendingLogin = (async () => {
      let response: Response;
      try {
        response = await doFetch(`${config.siteUrl}/api/v1/auth/universal-auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ clientId: config.clientId, clientSecret: config.clientSecret }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw providerError("auth.login", null, error);
      }
      if (!response.ok) throw providerError("auth.login", response.status);
      const body = (await response.json().catch(() => null)) as
        | { accessToken?: unknown; expiresIn?: unknown }
        | null;
      const accessToken = typeof body?.accessToken === "string" ? body.accessToken : null;
      if (!accessToken) throw providerError("auth.login", 502);
      const expiresInSec = typeof body?.expiresIn === "number" && body.expiresIn > 0 ? body.expiresIn : 300;
      const lifetimeMs = expiresInSec * 1000;
      token = {
        key,
        accessToken,
        expiresAt: now() + Math.max(lifetimeMs - TOKEN_EXPIRY_SKEW_MS, lifetimeMs / 2),
      };
      return accessToken;
    })().finally(() => {
      pendingLogin = null;
    });
    return pendingLogin;
  }

  /** Authenticated request; on 401 the token is dropped and the call is retried once. */
  async function api(
    config: InfisicalEnvConfig,
    operation: string,
    path: string,
    init: { method?: string; query?: Record<string, string>; body?: unknown } = {},
  ): Promise<unknown> {
    const url = new URL(`${config.siteUrl}${path}`);
    for (const [name, value] of Object.entries(init.query ?? {})) url.searchParams.set(name, value);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const accessToken = await login(config);
      let response: Response;
      try {
        response = await doFetch(url.toString(), {
          method: init.method ?? "GET",
          headers: {
            authorization: `Bearer ${accessToken}`,
            accept: "application/json",
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw providerError(operation, null, error);
      }
      if (response.status === 401 && attempt === 0) {
        token = null;
        continue;
      }
      if (!response.ok) throw providerError(operation, response.status);
      return response.json().catch(() => {
        throw providerError(operation, 502);
      });
    }
    throw providerError(operation, 401);
  }

  function scopeQuery(ref: Pick<InfisicalSecretRef, "projectId" | "environment" | "secretPath">) {
    return { workspaceId: ref.projectId, environment: ref.environment, secretPath: ref.secretPath };
  }

  async function readValue(config: InfisicalEnvConfig, ref: InfisicalSecretRef): Promise<string> {
    const cacheKey = formatInfisicalRef(ref);
    const cached = values.get(cacheKey);
    if (cached && cached.expiresAt > now()) return cached.value;
    values.delete(cacheKey);
    const body = (await api(config, "resolveVersion", `/api/v3/secrets/raw/${encodeURIComponent(ref.key)}`, {
      query: scopeQuery(ref),
    })) as { secret?: { secretValue?: unknown } } | null;
    const value = body?.secret?.secretValue;
    if (typeof value !== "string") throw providerError("resolveVersion", 502);
    values.set(cacheKey, { value, expiresAt: now() + valueTtlMs });
    return value;
  }

  function requireWrites(config: InfisicalEnvConfig) {
    if (!config.allowWrite) throw unprocessable(INFISICAL_READ_ONLY_MESSAGE);
  }

  function managedRef(
    defaults: ReturnType<typeof scopeDefaults>,
    context: SecretProviderWriteContext | undefined,
  ): InfisicalSecretRef {
    if (!context) throw unprocessable("Infisical writes need secret context");
    const key = context.secretKey.replace(/[^A-Za-z0-9_]+/g, "_").toUpperCase();
    return { ...defaults, key };
  }

  async function writeValue(
    config: InfisicalEnvConfig,
    operation: string,
    ref: InfisicalSecretRef,
    value: string,
    method: "POST" | "PATCH",
  ) {
    await api(config, operation, `/api/v3/secrets/raw/${encodeURIComponent(ref.key)}`, {
      method,
      body: {
        workspaceId: ref.projectId,
        environment: ref.environment,
        secretPath: ref.secretPath,
        secretValue: value,
        type: "shared",
      },
    });
    values.delete(formatInfisicalRef(ref));
  }

  function writtenVersion(ref: InfisicalSecretRef, value: string, source: InfisicalMaterial["source"]): PreparedSecretVersion {
    const valueSha256 = sha256Hex(value);
    return { ...referenceVersion(ref, source), valueSha256, fingerprintSha256: valueSha256 };
  }

  function descriptor() {
    const currentEnv = env();
    const allowWrite = writesAllowed(currentEnv);
    return {
      id: "infisical" as const,
      label: "Infisical",
      requiresExternalRef: !allowWrite,
      supportsManagedValues: allowWrite,
      supportsExternalReferences: true,
      supportsExternalValueWrites: allowWrite,
      configured: readinessFromEnv(currentEnv).length === 0,
    };
  }

  async function healthCheck(input?: {
    providerConfig?: SecretProviderVaultRuntimeConfig | null;
  }): Promise<SecretProviderHealthCheck> {
    const missing = readinessFromEnv(env());
    if (missing.length > 0) {
      return {
        provider: "infisical",
        status: "warn",
        message: "Infisical is not set up yet.",
        warnings: [`Missing ${missing.join(", ")} in the Paperclip server environment.`],
        details: {
          configured: false,
          authenticated: false,
          missingConfig: missing,
          setupSteps: [...INFISICAL_SETUP_STEPS],
        },
      };
    }
    let config: InfisicalEnvConfig;
    let scope: ReturnType<typeof scopeDefaults>;
    try {
      config = loadConfig();
      scope = scopeDefaults(config, input?.providerConfig);
    } catch (error) {
      return {
        provider: "infisical",
        status: "error",
        message: error instanceof Error ? error.message : "Infisical config is invalid.",
        details: { configured: false, authenticated: false, setupSteps: [...INFISICAL_SETUP_STEPS] },
      };
    }
    const details = {
      configured: true,
      siteUrl: config.siteUrl,
      projectId: scope.projectId,
      environment: scope.environment,
      secretPath: scope.secretPath,
      writesAllowed: config.allowWrite,
    };
    // A health check is also the refresh path: it drops cached values and the token.
    values.clear();
    token = null;
    try {
      await login(config);
    } catch (error) {
      const code = error instanceof SecretProviderClientError ? error.code : "provider_error";
      return {
        provider: "infisical",
        status: "error",
        message: error instanceof SecretProviderClientError ? error.message : "Infisical login failed.",
        details: { ...details, authenticated: false, code },
      };
    }
    try {
      // Reach the project and environment without reading any value.
      await api(config, "healthCheck", "/api/v3/secrets/raw", {
        query: { ...scopeQuery(scope), viewSecretValue: "false", recursive: "false" },
      });
    } catch (error) {
      return {
        provider: "infisical",
        status: "error",
        message:
          error instanceof SecretProviderClientError
            ? `Signed in to Infisical, but could not reach ${scope.projectId}/${scope.environment}: ${error.message}`
            : "Signed in to Infisical, but could not reach the project.",
        details: { ...details, authenticated: true, reachable: false },
      };
    }
    return {
      provider: "infisical",
      status: config.allowWrite ? "warn" : "ok",
      message: `Reading from Infisical project ${scope.projectId}, environment ${scope.environment}.`,
      warnings: config.allowWrite
        ? ["INFISICAL_ALLOW_WRITE is on: Paperclip can create and change secrets in Infisical."]
        : [],
      details: { ...details, authenticated: true, reachable: true },
    };
  }

  return {
    id: "infisical",
    descriptor,
    async validateConfig(input) {
      const warnings: string[] = [];
      const missing = readinessFromEnv(env());
      if (missing.length > 0) {
        return { ok: false, warnings: [`Infisical is not set up: missing ${missing.join(", ")}`] };
      }
      scopeDefaults(loadConfig(), input?.providerConfig);
      if (writesAllowed(env())) warnings.push("INFISICAL_ALLOW_WRITE is on");
      return { ok: true, warnings };
    },
    async createSecret(input) {
      const config = loadConfig();
      requireWrites(config);
      const defaults = scopeDefaults(config, input.providerConfig);
      const ref = input.externalRef?.trim()
        ? parseInfisicalRef(input.externalRef, defaults)
        : managedRef(defaults, input.context);
      await writeValue(config, "createSecret", ref, input.value, "POST");
      return writtenVersion(ref, input.value, "managed");
    },
    async createVersion(input) {
      const config = loadConfig();
      requireWrites(config);
      const defaults = scopeDefaults(config, input.providerConfig);
      const ref = input.externalRef?.trim()
        ? parseInfisicalRef(input.externalRef, defaults)
        : managedRef(defaults, input.context);
      await writeValue(config, "createVersion", ref, input.value, "PATCH");
      return writtenVersion(ref, input.value, "managed");
    },
    async updateExternalSecretValue(input) {
      const config = loadConfig();
      requireWrites(config);
      const ref = parseInfisicalRef(input.externalRef, scopeDefaults(config, input.providerConfig));
      await writeValue(config, "updateExternalSecretValue", ref, input.value, "PATCH");
      return writtenVersion(ref, input.value, "external_reference");
    },
    async linkExternalSecret(input) {
      const config = loadConfig();
      const ref = parseInfisicalRef(input.externalRef, scopeDefaults(config, input.providerConfig));
      return referenceVersion(ref, "external_reference");
    },
    async listRemoteSecrets(input): Promise<RemoteSecretListResult> {
      const config = loadConfig();
      const scope = scopeDefaults(config, input.providerConfig);
      const body = (await api(config, "listSecrets", "/api/v3/secrets/raw", {
        query: { ...scopeQuery(scope), recursive: "true", include_imports: "false", viewSecretValue: "false" },
      })) as { secrets?: Array<Record<string, unknown>> } | null;
      // Names only: copy the key and path out and drop everything else, values included.
      const seen = new Set<string>();
      const refs: InfisicalSecretRef[] = [];
      for (const entry of body?.secrets ?? []) {
        const key = typeof entry.secretKey === "string" ? entry.secretKey : null;
        if (!key || !KEY_RE.test(key)) continue;
        const secretPath = normalizeSecretPath(
          typeof entry.secretPath === "string" ? entry.secretPath : scope.secretPath,
        );
        const ref = { projectId: scope.projectId, environment: scope.environment, secretPath, key };
        const id = formatInfisicalRef(ref);
        if (seen.has(id)) continue;
        seen.add(id);
        refs.push(ref);
      }
      const query = input.query?.trim().toLowerCase();
      const filtered = refs
        .filter((ref) => !query || infisicalDisplayPath(ref).toLowerCase().includes(query))
        .map((ref) => [infisicalDisplayPath(ref), ref] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, ref]) => ref);
      const pageSize =
        input.pageSize && Number.isFinite(input.pageSize)
          ? Math.min(Math.max(Math.trunc(input.pageSize), 1), 100)
          : DEFAULT_PAGE_SIZE;
      const offset = Math.max(Number.parseInt(input.nextToken ?? "0", 10) || 0, 0);
      const page = filtered.slice(offset, offset + pageSize);
      return {
        nextToken: offset + pageSize < filtered.length ? String(offset + pageSize) : null,
        secrets: page.map((ref) => ({
          externalRef: formatInfisicalRef(ref),
          name: ref.key,
          providerVersionRef: null,
          metadata: {
            projectId: ref.projectId,
            environment: ref.environment,
            secretPath: ref.secretPath,
            displayPath: infisicalDisplayPath(ref),
          },
        })),
      };
    },
    async resolveVersion(input) {
      const config = loadConfig();
      const material = asInfisicalMaterial(input.material);
      return readValue(config, material);
    },
    async deleteOrArchive() {
      // Infisical owns the secret. Removing it in Paperclip only drops the reference.
    },
    healthCheck,
    clearCache(input) {
      const ref = input?.externalRef?.trim();
      if (ref) values.delete(ref);
      else values.clear();
      if (input?.includeToken ?? !ref) token = null;
    },
  };
}

export const infisicalProvider = createInfisicalProvider();
