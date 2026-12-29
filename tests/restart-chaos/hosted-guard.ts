export const HOSTED_TEST_DOMAIN_SUFFIXES_ENV = "PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES";
export const HOSTED_SHARED_STAGING_HOSTS_ENV = "PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS";
export const HOSTED_SHARED_STAGING_HOSTS_NONE = "none";
export const HOSTED_RESERVED_LABELS_ENV = "PAPERCLIP_HOSTED_RESERVED_LABELS";

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MULTI_LABEL_DNS_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DEFAULT_RESERVED_LABELS = new Set(["admin", "admin-staging", "my", "my-staging", "api", "cloud", "www", "app"]);

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Parse allowed single-stack test domain suffixes from
 * `PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES`.
 *
 * Fail closed: an unset/empty variable yields an empty suffix list (matching no
 * hosts), and any malformed suffix (wildcard, single-label TLD, URL scheme,
 * whitespace, invalid DNS label) is reported in `invalid` so callers refuse all
 * hosted targets rather than failing open.
 */
export function parseAllowedTestDomainSuffixes(env: NodeJS.ProcessEnv = process.env): {
  suffixes: readonly string[];
  invalid: readonly string[];
} {
  const entries = splitCsv(env[HOSTED_TEST_DOMAIN_SUFFIXES_ENV]);
  const suffixes: string[] = [];
  const invalid: string[] = [];
  for (const entry of entries) {
    const normalized = entry.startsWith(".") ? entry.slice(1) : entry;
    if (!normalized || !MULTI_LABEL_DNS_DOMAIN.test(normalized)) {
      invalid.push(entry);
      continue;
    }
    if (!suffixes.includes(normalized)) suffixes.push(normalized);
  }
  return { suffixes, invalid };
}

/**
 * Parse explicitly refused shared-staging FQDNs from
 * `PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS`.
 *
 * Fail closed:
 * - An unset or blank variable returns `configured: false` so hosted guards
 *   never silently drop shared-staging protection when only
 *   `PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES` is configured.
 * - Operators with no shared staging hosts under the allowed suffixes must
 *   explicitly set `PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS=none`.
 * - Any malformed entry (for example a URL with a scheme, a single-label host,
 *   or `none` mixed with hostnames) is reported in `invalid`.
 */
export function parseSharedStagingHosts(env: NodeJS.ProcessEnv = process.env): {
  configured: boolean;
  hosts: ReadonlySet<string>;
  invalid: readonly string[];
} {
  const entries = splitCsv(env[HOSTED_SHARED_STAGING_HOSTS_ENV]);
  const hosts = new Set<string>();
  const invalid: string[] = [];
  if (entries.length === 0) {
    return { configured: false, hosts, invalid };
  }
  if (entries.length === 1 && entries[0] === HOSTED_SHARED_STAGING_HOSTS_NONE) {
    return { configured: true, hosts, invalid };
  }
  for (const entry of entries) {
    if (!MULTI_LABEL_DNS_DOMAIN.test(entry)) {
      invalid.push(entry);
      continue;
    }
    hosts.add(entry);
  }
  return { configured: invalid.length === 0, hosts, invalid };
}

/**
 * Parse reserved leading host labels from `PAPERCLIP_HOSTED_RESERVED_LABELS`,
 * merged with built-in defaults.
 *
 * Fail closed: any malformed label is reported in `invalid` so callers never
 * silently drop an intended exclusion.
 */
export function parseReservedLabels(env: NodeJS.ProcessEnv = process.env): {
  labels: ReadonlySet<string>;
  invalid: readonly string[];
} {
  const labels = new Set<string>(DEFAULT_RESERVED_LABELS);
  const invalid: string[] = [];
  for (const entry of splitCsv(env[HOSTED_RESERVED_LABELS_ENV])) {
    if (!DNS_LABEL.test(entry)) {
      invalid.push(entry);
      continue;
    }
    labels.add(entry);
  }
  return { labels, invalid };
}

/**
 * Returns true only when:
 * - `PAPERCLIP_HOSTED_TEST_DOMAIN_SUFFIXES` is validly configured and non-empty,
 * - `PAPERCLIP_HOSTED_SHARED_STAGING_HOSTS` is explicitly configured (either
 *   valid FQDNs or `"none"`) and does not include `host`,
 * - `PAPERCLIP_HOSTED_RESERVED_LABELS` (if set) contains no malformed labels,
 * - `host` is a single-label `<name>.<suffix>` host whose leading label is not
 *   reserved.
 *
 * Fails closed whenever unconfigured or misconfigured.
 */
export function isAllowedTestStackHost(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower) return false;
  const sharedStaging = parseSharedStagingHosts(env);
  if (!sharedStaging.configured || sharedStaging.invalid.length > 0 || sharedStaging.hosts.has(lower)) {
    return false;
  }
  const reserved = parseReservedLabels(env);
  if (reserved.invalid.length > 0) return false;
  const { suffixes, invalid } = parseAllowedTestDomainSuffixes(env);
  if (invalid.length > 0 || suffixes.length === 0) return false;
  return suffixes.some((suffix) => {
    const dotted = `.${suffix}`;
    if (!lower.endsWith(dotted)) return false;
    const prefix = lower.slice(0, -dotted.length);
    return DNS_LABEL.test(prefix) && !reserved.labels.has(prefix);
  });
}

export interface HostedTarget {
  baseUrl: string;
  host: string;
}

export class HostedTargetError extends Error {
  constructor(message: string) { super(message); this.name = "HostedTargetError"; }
}

export function hostedTarget(
  baseUrl: string | undefined,
  allow: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): HostedTarget {
  if (!baseUrl) throw new HostedTargetError("Hosted mode needs --hosted-base-url <https://host>");
  if (!allow) throw new HostedTargetError("Hosted mode needs --hosted-allow <host>, the same host as --hosted-base-url");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new HostedTargetError(`--hosted-base-url is not a URL: ${baseUrl}`); }
  if (url.protocol !== "https:") throw new HostedTargetError("--hosted-base-url must use https");
  if (url.username || url.password || url.port || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new HostedTargetError("--hosted-base-url must be a bare origin (https://host), with no path, port, query or credentials");
  }
  const host = url.hostname.toLowerCase();
  const allowed = allow.trim().toLowerCase();
  if (host !== allowed) throw new HostedTargetError(`--hosted-allow ${allowed} does not match the --hosted-base-url host ${host}`);
  const sharedStaging = parseSharedStagingHosts(env);
  if (sharedStaging.invalid.length > 0) {
    throw new HostedTargetError(
      `${host} is refused: ${HOSTED_SHARED_STAGING_HOSTS_ENV} contains invalid host(s): ${sharedStaging.invalid.join(", ")}`,
    );
  }
  if (sharedStaging.hosts.has(host)) {
    throw new HostedTargetError(`${host} is refused: the harness never writes to the shared staging instance`);
  }
  const reserved = parseReservedLabels(env);
  if (reserved.invalid.length > 0) {
    throw new HostedTargetError(
      `${host} is refused: ${HOSTED_RESERVED_LABELS_ENV} contains invalid label(s): ${reserved.invalid.join(", ")}`,
    );
  }
  const { suffixes, invalid } = parseAllowedTestDomainSuffixes(env);
  if (invalid.length > 0) {
    throw new HostedTargetError(
      `${host} is refused: ${HOSTED_TEST_DOMAIN_SUFFIXES_ENV} contains invalid domain suffix(es): ${invalid.join(", ")}`,
    );
  }
  if (suffixes.length === 0) {
    throw new HostedTargetError(
      `${host} is refused: set ${HOSTED_TEST_DOMAIN_SUFFIXES_ENV} to the allowed single-stack test domain suffix(es)`,
    );
  }
  if (!sharedStaging.configured) {
    throw new HostedTargetError(
      `${host} is refused: set ${HOSTED_SHARED_STAGING_HOSTS_ENV} to the refused shared staging host(s) or "${HOSTED_SHARED_STAGING_HOSTS_NONE}" if none exist`,
    );
  }
  if (!isAllowedTestStackHost(host, env)) {
    throw new HostedTargetError(
      `${host} is refused: hosted mode only targets a single-stack <name>.<suffix> host under ${suffixes.join(" or ")}`,
    );
  }
  return { baseUrl: `https://${host}`, host };
}

export function assertSameOrigin(target: HostedTarget, url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== target.host || parsed.port) {
    throw new HostedTargetError(`Refusing a request to ${parsed.origin}: hosted mode only talks to ${target.baseUrl}`);
  }
}
