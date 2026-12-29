import {
  HOSTED_RESERVED_LABELS_ENV,
  HOSTED_SHARED_STAGING_HOSTS_ENV,
  HOSTED_SHARED_STAGING_HOSTS_NONE,
  HOSTED_TEST_DOMAIN_SUFFIXES_ENV,
  isAllowedTestStackHost,
  parseAllowedTestDomainSuffixes,
  parseReservedLabels,
  parseSharedStagingHosts,
} from "../../tests/restart-chaos/hosted-guard.ts";

export const TARGET_KINDS = ["local", "test-stack", "shared-staging", "production"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export interface Target {
  baseUrl: string;
  host: string;
  kind: TargetKind;
}

export class TargetRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetRefused";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Classify a host into a safety tier. Fails closed: when any host-guard
 * environment variable is malformed, or when
 * `PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES` or
 * `PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS` (list of FQDNs or `"none"`) is unset,
 * every non-local host classifies as `production` rather than dropping
 * exclusions or permitting `test-stack` classification.
 */
export function classifyHost(host: string, env: NodeJS.ProcessEnv = process.env): TargetKind {
  const lower = host.toLowerCase();
  if (LOCAL_HOSTS.has(lower) || lower.endsWith(".localhost")) return "local";
  const sharedStaging = parseSharedStagingHosts(env);
  if (sharedStaging.invalid.length > 0) return "production";
  if (sharedStaging.hosts.has(lower)) return "shared-staging";
  if (isAllowedTestStackHost(lower, env)) return "test-stack";
  return "production";
}

function assertValidHostedGuardEnv(host: string, requestedKind: TargetKind, env: NodeJS.ProcessEnv = process.env): void {
  const sharedStaging = parseSharedStagingHosts(env);
  if (sharedStaging.invalid.length > 0) {
    throw new TargetRefused(
      `${host} is refused: ${HOSTED_SHARED_STAGING_HOSTS_ENV} contains invalid host(s): ${sharedStaging.invalid.join(", ")}`,
    );
  }
  const reserved = parseReservedLabels(env);
  if (reserved.invalid.length > 0) {
    throw new TargetRefused(
      `${host} is refused: ${HOSTED_RESERVED_LABELS_ENV} contains invalid label(s): ${reserved.invalid.join(", ")}`,
    );
  }
  const allowed = parseAllowedTestDomainSuffixes(env);
  if (allowed.invalid.length > 0) {
    throw new TargetRefused(
      `${host} is refused: ${HOSTED_TEST_DOMAIN_SUFFIXES_ENV} contains invalid domain suffix(es): ${allowed.invalid.join(", ")}`,
    );
  }
  if (allowed.suffixes.length > 0 && !sharedStaging.configured) {
    throw new TargetRefused(
      `${host} is refused: set ${HOSTED_SHARED_STAGING_HOSTS_ENV} to the shared staging host(s) or "${HOSTED_SHARED_STAGING_HOSTS_NONE}" before targeting hosted test stacks`,
    );
  }
}

export interface TargetInput {
  baseUrl: string | undefined;
  kind: string | undefined;
  allowSharedStaging: boolean;
  allowProductionHost: string | undefined;
  env?: NodeJS.ProcessEnv;
}

export function resolveTarget(input: TargetInput): Target {
  if (!input.baseUrl) throw new TargetRefused("Set the target with --base-url <origin> or PAPERCLIP_SCALE_BASE_URL");
  if (!input.kind) throw new TargetRefused(`--target-kind is required: one of ${TARGET_KINDS.join(", ")}`);
  if (!(TARGET_KINDS as readonly string[]).includes(input.kind)) {
    throw new TargetRefused(`--target-kind ${input.kind} is not one of ${TARGET_KINDS.join(", ")}`);
  }
  const requestedKind = input.kind as TargetKind;
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    throw new TargetRefused("The base URL is not a valid URL");
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new TargetRefused("The base URL must be a bare origin, with no path, query or credentials");
  }
  const host = url.hostname.toLowerCase();
  const isLocal = LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
  if (!isLocal) assertValidHostedGuardEnv(host, requestedKind, input.env);
  const kind = classifyHost(host, input.env);
  if (kind !== requestedKind) {
    throw new TargetRefused(`${host} looks like a ${kind} host, not ${requestedKind}; refusing`);
  }
  if (kind !== "local" && url.protocol !== "https:") throw new TargetRefused("A hosted target must use https");
  if (kind !== "local" && url.port) throw new TargetRefused("A hosted target must not name a port");
  if (kind === "shared-staging" && !input.allowSharedStaging) {
    throw new TargetRefused(`${host} is the shared staging instance; it needs the owner's go-ahead and --allow-shared-staging`);
  }
  if (kind === "production" && input.allowProductionHost?.toLowerCase() !== host) {
    throw new TargetRefused(`${host} looks like a production host; refusing unless --allow-production-host ${host} is also given`);
  }
  return { baseUrl: url.origin, host, kind };
}

export function assertSameOrigin(target: Target, url: string): void {
  if (new URL(url).origin !== target.baseUrl) throw new TargetRefused(`Refusing a request outside ${target.baseUrl}`);
}
