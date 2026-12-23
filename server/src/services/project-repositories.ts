import { connectionGrants, toolConnections } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { ghFetch, readGitHubResponseJson } from "./github-fetch.js";
import type { ProjectRepository, ProjectWorkspace } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { isConnectionGrantAudienceAllowed } from "./tool-gateway.js";
import { RepositoryCatalogUnavailableError } from "./repository-catalog-unavailable-error.js";
import { readGitHubRepositoryCatalogFailure } from "./tool-access/github-repository-catalog-failure.js";

export function canBrowseProjectRepositoryGrant(input: {
  grant: { status: string; kind: string; subjectUserId: string | null };
  userId: string | null;
  activeMember: boolean;
  audience: string[];
}) {
  const { grant, userId, activeMember, audience } = input;
  if (grant.status !== "active") return false;
  if (grant.kind === "user") return Boolean(userId && activeMember && grant.subjectUserId === userId);
  return grant.kind === "organization" && isConnectionGrantAudienceAllowed(audience, userId, activeMember);
}

export function mergeProjectRepository(
  repositories: Map<string, ProjectRepository>,
  repo: { id: string; fullName: string; private?: boolean; ownerType?: ProjectRepository["ownerType"] },
  connectionName: string,
  connectionId?: string,
) {
  const previous = repositories.get(repo.id);
  repositories.set(repo.id, {
    ...repo, url: `https://github.com/${repo.fullName}`,
    connections: [...new Set([...(previous?.connections ?? []), connectionName])],
    ...(connectionId ? { connectionIds: [...new Set([...(previous?.connectionIds ?? []), connectionId])] } : {}),
  });
}

/** Prefer current provider metadata; unavailable existing selections can remain. */
export function resolveProjectRepositorySelection(
  ids: string[],
  available: ProjectRepository[],
  existing: Pick<ProjectWorkspace, "name" | "repoUrl" | "metadata">[] = [],
): ProjectRepository[] {
  return [...new Set(ids)].map((id) => {
    const current = available.find((repo) => repo.id === id);
    if (current) return current;
    const retained = existing.find((workspace) => workspace.metadata?.githubRepositoryId === id && workspace.repoUrl);
    if (retained) return { id, fullName: retained.name, url: retained.repoUrl!, connections: [],
      ...(typeof retained.metadata?.githubRepositoryPrivate === "boolean" ? { private: retained.metadata.githubRepositoryPrivate } : {}) };
    throw unprocessable("A selected GitHub repository is no longer available. Refresh repositories and try again.");
  });
}

/** Register an existing GitHub URL without assuming it is in the connection catalog.
 * No fetch or credential sharing: execution uses the normal repository access policy.
 */
export function normalizeProjectRepositoryUrl(value: string): { fullName: string; url: string } {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw unprocessable("Repository URL must be an HTTPS GitHub repository URL"); }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw unprocessable("Repository URL must be an HTTPS GitHub repository URL without credentials, query, or fragment");
  }
  const path = parsed.pathname.replace(/\/$/, "").replace(/\.git$/, "");
  if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path) || path.split("/").some(part => part === "." || part === "..")) {
    throw unprocessable("Repository URL must identify a GitHub owner and repository");
  }
  return { fullName: path.slice(1), url: `https://github.com${path}` };
}

const PUBLIC_REPO_DISCOVERY_TTL_MS = 5 * 60_000;
const PUBLIC_REPO_DISCOVERY_MAX_ENTRIES = 256;
const REPOSITORY_VISIBILITY_UNAVAILABLE =
  "Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.";

type PublicRepoDiscoveryEntry = {
  kind: "public" | "unavailable";
  expiresAt: number;
};

const publicRepoDiscoveryCache = new Map<string, PublicRepoDiscoveryEntry>();
const publicRepoDiscoveryInFlight = new Map<string, Promise<boolean>>();

export function resetPublicRepositoryDiscoveryCacheForTest(): void {
  publicRepoDiscoveryCache.clear();
  publicRepoDiscoveryInFlight.clear();
}

function setPublicRepoDiscoveryCacheEntry(key: string, kind: PublicRepoDiscoveryEntry["kind"]): void {
  const now = Date.now();
  publicRepoDiscoveryCache.delete(key);
  if (publicRepoDiscoveryCache.size >= PUBLIC_REPO_DISCOVERY_MAX_ENTRIES) {
    for (const [entryKey, entry] of publicRepoDiscoveryCache) {
      if (entry.expiresAt <= now) publicRepoDiscoveryCache.delete(entryKey);
    }
  }
  while (publicRepoDiscoveryCache.size >= PUBLIC_REPO_DISCOVERY_MAX_ENTRIES) {
    const oldestKey = publicRepoDiscoveryCache.keys().next().value;
    if (oldestKey === undefined) break;
    publicRepoDiscoveryCache.delete(oldestKey);
  }
  publicRepoDiscoveryCache.set(key, { kind, expiresAt: now + PUBLIC_REPO_DISCOVERY_TTL_MS });
}

/** Use the freshest active catalog visibility (the UI lock), then retained selections. Legacy URL-only
 * sources need anonymous discovery; unknown visibility must never start a private clone. */
export async function loadProjectRepositoryVisibility(
  db: import("@paperclipai/db").Db,
  companyId: string,
  options?: { bypassDiscoveryCache?: boolean },
) {
  const catalogs = await db.select({
    github: sql<NonNullable<typeof connectionGrants.$inferSelect.providerTenant>["github"]>`${connectionGrants.providerTenant}->'github'`,
  })
    .from(connectionGrants).innerJoin(toolConnections, and(
      eq(toolConnections.id, connectionGrants.connectionId), eq(toolConnections.companyId, companyId),
    )).where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.status, "active"),
      eq(toolConnections.status, "active"), eq(toolConnections.enabled, true)));
  const visibility = new Map<string, { current?: { private: boolean; refreshedAt: number }; legacy: boolean; conflicting: boolean }>();
  for (const { github } of catalogs) {
    const refreshedAt = Date.parse(github?.lastAccessRefreshAt ?? "");
    const catalog = new Map<string, boolean>();
    for (const repo of github?.repositories ?? []) {
      if (typeof repo.private === "boolean") {
        const name = repo.fullName.toLowerCase();
        catalog.set(name, catalog.get(name) === true || repo.private);
      }
    }
    for (const [name, isPrivate] of catalog) {
      const entry = visibility.get(name) ?? { legacy: isPrivate, conflicting: false };
      entry.conflicting ||= entry.legacy !== isPrivate;
      if (Number.isFinite(refreshedAt) && (!entry.current || refreshedAt > entry.current.refreshedAt)) {
        entry.current = { private: isPrivate, refreshedAt };
      }
      visibility.set(name, entry);
    }
  }
  const bypassDiscoveryCache = options?.bypassDiscoveryCache === true;
  const discoveries = new Map<string, Promise<boolean>>();
  return async (workspace: Pick<ProjectWorkspace, "repoUrl" | "metadata">): Promise<boolean> => {
    const repo = normalizeProjectRepositoryUrl(workspace.repoUrl!);
    const name = repo.fullName.toLowerCase();
    const entry = visibility.get(name);
    if (entry?.current) return entry.current.private;
    if (workspace.metadata?.githubRepositoryUrl === repo.url && typeof workspace.metadata.githubRepositoryPrivate === "boolean") {
      return workspace.metadata.githubRepositoryPrivate;
    }
    if (entry && !entry.conflicting) return entry.legacy;
    let discovery = discoveries.get(name);
    if (!discovery) {
      discovery = discoverPublicProjectRepository(repo.fullName, { bypassCache: bypassDiscoveryCache });
      discoveries.set(name, discovery);
    }
    return discovery;
  };
}

export async function projectRepositoryIsPrivate(
  db: import("@paperclipai/db").Db,
  companyId: string,
  workspace: Pick<ProjectWorkspace, "repoUrl" | "metadata">,
): Promise<boolean> {
  return (await loadProjectRepositoryVisibility(db, companyId, { bypassDiscoveryCache: true }))(workspace);
}

async function fetchPublicProjectRepository(fullName: string, key: string): Promise<boolean> {
  const url = `https://api.github.com/repos/${fullName}`;
  const response = await ghFetch(url, {
    headers: { Accept: "application/vnd.github+json" }, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) {
    // The request timeout stays armed while the body streams; the shared reader
    // turns a stall into the usual 422 instead of a raw AbortError.
    const result = await readGitHubResponseJson<{ full_name?: string; private?: boolean }>(response, url);
    if (result.full_name?.toLowerCase() === key && result.private === false) {
      setPublicRepoDiscoveryCacheEntry(key, "public");
      return false;
    }
    setPublicRepoDiscoveryCacheEntry(key, "unavailable");
    throw unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE, { code: "github_repo_not_accessible" });
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 404) {
    setPublicRepoDiscoveryCacheEntry(key, "unavailable");
    throw unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE, { code: "github_repo_not_accessible" });
  }
  const catalogFailure = readGitHubRepositoryCatalogFailure(response);
  if (catalogFailure) {
    throw Object.assign(unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE), { cause: catalogFailure });
  }
  if (response.status === 401 || response.status === 403) {
    throw unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE, { code: "github_auth_required" });
  }
  if (response.status >= 400 && response.status < 500) {
    throw unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE, { code: "github_repo_not_accessible" });
  }
  throw Object.assign(unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE), {
    cause: new RepositoryCatalogUnavailableError(),
  });
}

async function discoverPublicProjectRepository(
  fullName: string,
  options?: { bypassCache?: boolean },
): Promise<boolean> {
  const key = fullName.toLowerCase();
  if (!options?.bypassCache) {
    const cached = publicRepoDiscoveryCache.get(key);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        // Refresh insertion order for LRU eviction.
        publicRepoDiscoveryCache.delete(key);
        publicRepoDiscoveryCache.set(key, cached);
        if (cached.kind === "public") return false;
        throw unprocessable(REPOSITORY_VISIBILITY_UNAVAILABLE, { code: "github_repo_not_accessible" });
      }
      publicRepoDiscoveryCache.delete(key);
    }
    const existing = publicRepoDiscoveryInFlight.get(key);
    if (existing) return existing;
    const request = fetchPublicProjectRepository(fullName, key).finally(() => {
      if (publicRepoDiscoveryInFlight.get(key) === request) {
        publicRepoDiscoveryInFlight.delete(key);
      }
    });
    publicRepoDiscoveryInFlight.set(key, request);
    return request;
  }
  return fetchPublicProjectRepository(fullName, key);
}
