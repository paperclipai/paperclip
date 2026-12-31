/**
 * Normalized repository identity for a project workspace.
 *
 * `host`, `path` and `canonicalUrl` are derived from the workspace URL and are
 * lookup hints only: two URLs that normalize to the same path are not proof
 * that they name the same repository. `hostRepoId` is the host's stable
 * repository ID when Core has one recorded (GitHub `metadata.githubRepositoryId`).
 */
export interface RepositoryIdentity {
  /** Lowercase host name, with a non-default port when present (`github.com`, `git.example.com:8443`). */
  host: string;
  /** Repository path without leading/trailing slashes or `.git`. Exactly `<owner>/<repo>` and lowercased for github.com. */
  path: string;
  /** `https://<host>/<path>` without credentials, query, fragment or `.git`. */
  canonicalUrl: string;
  /** Host repository ID recorded by Core, when known. Never inferred from the URL. */
  hostRepoId: string | null;
}

const SCP_LIKE = /^(?:[A-Za-z0-9._~-]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/;
const CASE_INSENSITIVE_HOSTS = new Set(["github.com"]);
const SUPPORTED_PROTOCOLS = new Set(["https:", "ssh:", "git:"]);

/** `encoded` is a URL path, whose percent escapes are decoded; an SCP-style path is taken literally. */
function cleanPath(raw: string, encoded: boolean): string | null {
  let path = raw;
  if (encoded) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = path.split("/");
  if (!parts.length || parts.some((part) => !part || part === "." || part === ".." || /[\s\\?#]/.test(part))) return null;
  return parts.join("/");
}

function readHostRepoId(host: string, value: unknown): string | null {
  if (host !== "github.com") return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value.trim())) return value.trim();
  return null;
}

/**
 * Normalize a repository URL plus the host repository ID Core recorded for it.
 * Returns `null` when the URL is missing or is not a recognizable remote
 * repository URL (for example a local path).
 */
export function normalizeRepositoryIdentity(
  repoUrl: string | null | undefined,
  hostRepoId?: unknown,
): RepositoryIdentity | null {
  const raw = typeof repoUrl === "string" ? repoUrl.trim() : "";
  if (!raw) return null;
  let host: string;
  let rawPath: string;
  // A Windows drive path (`C:/repo`, `C:\\repo`) is local, not `host:path`.
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(raw)) return null;
  const scp = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw) ? null : SCP_LIKE.exec(raw);
  if (scp) {
    host = scp[1]!.toLowerCase();
    rawPath = scp[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (!SUPPORTED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname || parsed.search || parsed.hash) return null;
    host = parsed.hostname.toLowerCase();
    // A port identifies an HTTPS endpoint; ssh/git ports are transport details.
    if (parsed.port && parsed.protocol === "https:") {
      host = `${host}:${parsed.port}`;
    }
    rawPath = parsed.pathname;
  }
  if (!/^[a-z0-9.-]+(?::[0-9]+)?$/.test(host) || host.startsWith(".") || host.endsWith(".")) return null;
  if (host.startsWith("www.") && host.slice(4) === "github.com") host = "github.com";
  let path = cleanPath(rawPath, !scp);
  if (!path) return null;
  // A GitHub repository is exactly `<owner>/<repo>`; other Git hosts allow any depth, including one segment.
  if (host === "github.com" && path.split("/").length !== 2) return null;
  if (CASE_INSENSITIVE_HOSTS.has(host)) path = path.toLowerCase();
  return {
    host,
    path,
    canonicalUrl: `https://${host}/${path}`,
    hostRepoId: readHostRepoId(host, hostRepoId),
  };
}

/**
 * Lookup key for a repository identity. A host ID gives `<host>#id:<id>`;
 * otherwise `<host>/<path>`. Only `#id:` keys identify a repository; path keys
 * are hints that a caller must verify before sharing state between workspaces.
 */
export function repositoryIdentityKey(identity: Pick<RepositoryIdentity, "host" | "path" | "hostRepoId">): string {
  return identity.hostRepoId ? `${identity.host}#id:${identity.hostRepoId}` : `${identity.host}/${identity.path}`;
}
