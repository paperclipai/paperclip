import {
  discoverLocalViewerAuth,
  resolveEffectiveAuthForSnapshot,
  sanitizeProfileInput,
} from "./auth.mjs";
import {
  formatIssueBody,
  mapWithConcurrency,
  parseEventSeq,
  parseIssueNumber,
  resolveSpeakerLabel,
  stripRedundantSchemaFences,
} from "./format.mjs";
import { serializeError } from "./security.mjs";

const MAX_THREAD_CACHE = 200;

export function normalizeLabelMutationBody(body) {
  const mergedIf =
    body?.if && typeof body.if === "object" && !Array.isArray(body.if) ? { ...body.if } : {};
  if (Array.isArray(body?.ifUnset)) {
    for (const key of body.ifUnset) {
      if (typeof key === "string" && key.trim()) mergedIf[key.trim()] = null;
    }
  }
  return {
    ...(body?.set && typeof body.set === "object" && !Array.isArray(body.set)
      ? { set: body.set }
      : {}),
    ...(Array.isArray(body?.unset) ? { unset: body.unset } : {}),
    ...(Object.keys(mergedIf).length > 0 ? { if: mergedIf } : {}),
  };
}

export function createViewerDataStore({ sdk, options, initialDiscovery, csrfToken }) {
  // Capture the resolved endpoint and repo-local trust bit once at startup so requests never drift to another server.
  const fixedApiBase = initialDiscovery.apiBase;
  const fixedApiBaseFromRepoLocal = initialDiscovery.apiBaseFromRepoLocal;

  let activeProfile =
    initialDiscovery.profile !== null ? sanitizeProfileInput(initialDiscovery.profile) : null;
  let companyOverride = initialDiscovery.company ? String(initialDiscovery.company).trim() : null;
  let cachedDiscovery = initialDiscovery;

  let apiHostLabel = fixedApiBase;
  try {
    apiHostLabel = new URL(fixedApiBase).host;
  } catch {
    // keep raw string
  }

  const threadCache = new Map();
  const resolvedCompanyIdCache = new Map();

  function pruneThreadCache() {
    while (threadCache.size > MAX_THREAD_CACHE) {
      const oldestKey = threadCache.keys().next().value;
      if (!oldestKey) break;
      threadCache.delete(oldestKey);
    }
  }

  function invalidateThreadCache(issueRef) {
    if (!issueRef) {
      threadCache.clear();
      return;
    }
    for (const [k, entry] of threadCache.entries()) {
      if (
        entry?.issue?.id === issueRef ||
        entry?.issue?.identifier?.toLowerCase() === String(issueRef).toLowerCase()
      ) {
        threadCache.delete(k);
      }
    }
  }

  function refreshDiscoverySnapshot() {
    cachedDiscovery = discoverLocalViewerAuth({
      apiBase: options.apiBase,
      explicitApiKey: options.apiKey,
      company: companyOverride ?? undefined,
      profile: activeProfile,
      pinnedApiBase: fixedApiBase,
      pinnedApiBaseFromRepoLocal: fixedApiBaseFromRepoLocal,
      homeDir: options.homeDir,
      cwd: options.cwd,
      env: options.env,
    });
  }

  function buildClient(reqUrl) {
    const queryAs = reqUrl?.searchParams?.has("as")
      ? sanitizeProfileInput(reqUrl.searchParams.get("as"))
      : activeProfile;
    const queryCompany = reqUrl?.searchParams?.get("company")?.trim() || companyOverride || undefined;

    const effectiveAuth = resolveEffectiveAuthForSnapshot(cachedDiscovery.snapshot, queryAs);
    if (effectiveAuth.hasUntrustedAmbientCredentials) {
      const err = new Error(
        `Refusing to send ambient credentials to untrusted repo-local apiBase '${fixedApiBase}'. Pass --api-base explicitly if you trust this endpoint.`,
      );
      err.status = 403;
      err.code = "untrusted_repo_api_base";
      throw err;
    }

    const baseFetch = options.fetchImpl ?? globalThis.fetch;
    // Pin apiBase to fixedApiBase so later context.json edits cannot redirect requests, while stripping any
    // ambient Authorization header when fixedApiBase came from an untrusted repo-local .paperclip/context.json.
    const guardedFetch =
      fixedApiBaseFromRepoLocal && !options.apiKey && effectiveAuth.authSource !== "profile"
        ? async (input, init) => {
            const headers = new Headers(init?.headers);
            headers.delete("authorization");
            return baseFetch(input, { ...init, headers });
          }
        : options.fetchImpl;

    const client = sdk.paperclip({
      apiBase: fixedApiBase,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(queryCompany ? { company: queryCompany } : {}),
      profile: queryAs,
      ...(guardedFetch ? { fetch: guardedFetch } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
    return {
      client,
      profile: queryAs,
      company: queryCompany ?? null,
      authSource: effectiveAuth.authSource,
    };
  }

  function updateSession({ profile, company }) {
    if (profile !== undefined) activeProfile = sanitizeProfileInput(profile);
    if (company !== undefined) {
      companyOverride =
        company === null || company === undefined ? null : String(company).trim() || null;
    }
    threadCache.clear();
    resolvedCompanyIdCache.clear();
    refreshDiscoverySnapshot();
  }

  async function resolveActiveCompanyId(client, scopeKey) {
    const cached = resolvedCompanyIdCache.get(scopeKey);
    if (cached) return cached;
    const whoami = await client.whoami();
    if (whoami?.companyId) {
      resolvedCompanyIdCache.set(scopeKey, whoami.companyId);
      return whoami.companyId;
    }
    return null;
  }

  async function readScopedThread(client, rawId, scopeKey) {
    const [activeCompanyId, detail] = await Promise.all([
      resolveActiveCompanyId(client, scopeKey),
      client.read(rawId),
    ]);
    if (!detail || detail.kind !== "thread") {
      const notFound = new Error(`Thread '${rawId}' not found.`);
      notFound.status = 404;
      notFound.code = "not_found";
      throw notFound;
    }
    if (activeCompanyId && detail.issue?.companyId && detail.issue.companyId !== activeCompanyId) {
      const crossCompany = new Error(`Thread '${rawId}' does not belong to the active company.`);
      crossCompany.status = 404;
      crossCompany.code = "not_found";
      throw crossCompany;
    }
    return detail;
  }

  async function buildSessionPayload(reqUrl) {
    const queryAs = reqUrl?.searchParams?.has("as")
      ? sanitizeProfileInput(reqUrl.searchParams.get("as"))
      : activeProfile;
    const queryCompany =
      reqUrl?.searchParams?.get("company")?.trim() || companyOverride || null;
    const effectiveAuth = resolveEffectiveAuthForSnapshot(cachedDiscovery.snapshot, queryAs);

    let whoami = null;
    let whoamiError = null;
    try {
      const { client } = buildClient(reqUrl);
      whoami = await client.whoami();
      if (whoami?.companyId) {
        resolvedCompanyIdCache.set(
          `${queryCompany ?? "default"}:${queryAs ?? "default"}`,
          whoami.companyId,
        );
      }
    } catch (err) {
      whoamiError = serializeError(err).body;
    }
    return {
      csrfToken,
      apiBase: fixedApiBase,
      apiHost: apiHostLabel,
      authSource: effectiveAuth.authSource,
      activeProfile: queryAs,
      companyOverride: queryCompany,
      discoveredProfiles: cachedDiscovery.discoveredProfiles,
      whoami,
      whoamiError,
    };
  }

  async function loadThreadCached(client, item, scopeKey) {
    const cacheKey = `${scopeKey}:${item.id}:${item.updatedAt}:${item.replyCount ?? 0}`;
    const cached = threadCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < 15_000) return cached.detail;
    const detail = await client.read(item.identifier || item.id);
    if (detail && detail.kind === "thread") {
      threadCache.set(cacheKey, { cachedAt: Date.now(), issue: detail.issue, detail });
      pruneThreadCache();
    }
    return detail;
  }

  async function buildActivityFeed(client, { labels, limit, scopeKey }) {
    const channels = await client.channels.list();
    const activeChannels = [...channels]
      .filter((ch) => (ch.threadCount ?? 0) > 0 || (ch.openTaskCount ?? 0) > 0)
      .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt))
      .slice(0, 16);

    const pages = await mapWithConcurrency(activeChannels, 4, async (ch) => {
      try {
        const page = await client.read(ch.path, {
          limit: 50,
          ...(labels.length > 0 ? { label: labels } : {}),
        });
        return page && page.kind === "channel" ? page : null;
      } catch {
        return null;
      }
    });

    const threadsById = new Map();
    let maxSeq = 0;
    for (const page of pages) {
      if (!page) continue;
      maxSeq = Math.max(maxSeq, parseEventSeq(page.cursor));
      for (const item of page.items ?? []) {
        maxSeq = Math.max(maxSeq, parseEventSeq(item.cursor));
        threadsById.set(item.id, item);
      }
    }

    const busyChannels = activeChannels.filter((ch) => (ch.threadCount ?? 0) > 50);
    if (maxSeq > 0 && busyChannels.length > 0) {
      const recentAfter = `evt_${Math.max(0, maxSeq - 250)}`;
      const recentPages = await mapWithConcurrency(busyChannels, 4, async (ch) => {
        try {
          const page = await client.read(ch.path, {
            after: recentAfter,
            limit: 50,
            ...(labels.length > 0 ? { label: labels } : {}),
          });
          return page && page.kind === "channel" ? page : null;
        } catch {
          return null;
        }
      });
      for (const page of recentPages) {
        if (!page) continue;
        maxSeq = Math.max(maxSeq, parseEventSeq(page.cursor));
        for (const item of page.items ?? []) {
          maxSeq = Math.max(maxSeq, parseEventSeq(item.cursor));
          threadsById.set(item.id, item);
        }
      }
    }

    const allThreads = [...threadsById.values()];
    const threadsWithReplies = [...allThreads]
      .filter((t) => (t.replyCount ?? 0) > 0)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 24);

    const threadDetailsById = new Map();
    await mapWithConcurrency(threadsWithReplies, 4, async (t) => {
      try {
        const detail = await loadThreadCached(client, t, scopeKey);
        if (detail && detail.kind === "thread") {
          threadDetailsById.set(t.id, detail);
          maxSeq = Math.max(maxSeq, parseEventSeq(detail.cursor));
        }
      } catch {
        // Fallback to latestReply on ChannelPage if full thread read fails
      }
    });

    const entries = [];
    for (const item of allThreads) {
      const detail = threadDetailsById.get(item.id);
      const pendingInteractions = Array.isArray(detail?.interactions)
        ? detail.interactions.filter((ix) => ix.status === "pending").length
        : 0;
      entries.push({
        id: `post:${item.id}`,
        kind: "post",
        threadId: item.id,
        identifier: item.identifier,
        channel: item.channel,
        speaker: resolveSpeakerLabel(
          item.actorProfile,
          null,
          item.assigneeAgentId,
          item.createdByUserId ?? item.userId,
        ),
        title: item.title,
        body: formatIssueBody(item),
        kvLabels: item.kvLabels ?? {},
        blocks: item.blocks ?? [],
        status: item.status,
        isPassivePost: Boolean(item.isPassivePost),
        resultSchemaRef: item.resultSchemaRef ?? null,
        claimHolderProfile: item.claimHolderProfile ?? null,
        claimLeaseExpiresAt: item.claimLeaseExpiresAt ?? null,
        replyCount: item.replyCount ?? 0,
        pendingInteractions,
        createdAt: item.createdAt,
        cursor: item.cursor,
      });

      const comments = Array.isArray(detail?.comments)
        ? detail.comments
        : item.latestReply
          ? [item.latestReply]
          : [];
      for (const comment of comments) {
        if (comment.internal) continue;
        maxSeq = Math.max(maxSeq, parseEventSeq(comment.cursor));
        entries.push({
          id: `reply:${comment.id}`,
          commentId: comment.id,
          kind: "reply",
          threadId: item.id,
          identifier: item.identifier,
          channel: item.channel,
          threadTitle: item.title,
          speaker: resolveSpeakerLabel(
            comment.actorProfile,
            comment.authorType,
            comment.authorAgentId,
            comment.authorUserId,
          ),
          body: stripRedundantSchemaFences(comment.body, comment.blocks),
          kvLabels: comment.kvLabels ?? {},
          blocks: comment.blocks ?? [],
          createdAt: comment.createdAt,
          cursor: comment.cursor,
        });
      }
    }

    entries.sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (diff !== 0) return diff;
      if (a.threadId === b.threadId) {
        if (a.kind !== b.kind) return a.kind === "reply" ? -1 : 1;
        return parseEventSeq(b.cursor) - parseEventSeq(a.cursor);
      }
      const idDiff = parseIssueNumber(b.identifier) - parseIssueNumber(a.identifier);
      return idDiff !== 0 ? idDiff : parseEventSeq(b.cursor) - parseEventSeq(a.cursor);
    });

    return {
      items: entries.slice(0, limit).reverse(),
      channels,
      cursor: maxSeq > 0 ? `evt_${maxSeq}` : null,
    };
  }

  async function listTasksForBucket(client, { bucket, channel, labels, limit }) {
    const baseFilters = {
      ...(channel ? { channel } : {}),
      ...(labels.length > 0 ? { label: labels } : {}),
    };

    if (bucket === "blocked") {
      const [explicitBlocked, todoPage] = await Promise.all([
        client.tasks.list({ ...baseFilters, status: ["blocked", "in_review"], limit }),
        client.tasks.list({ ...baseFilters, status: "todo", limit: 200 }),
      ]);
      const merged = new Map();
      for (const item of explicitBlocked.items ?? []) merged.set(item.id, item);
      for (const item of todoPage.items ?? []) {
        if (Array.isArray(item.blockedByIssueIds) && item.blockedByIssueIds.length > 0) {
          merged.set(item.id, item);
        }
      }
      const sorted = [...merged.values()]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, limit)
        .map((item) => ({
          ...item,
          speaker: resolveSpeakerLabel(
            item.actorProfile,
            null,
            item.assigneeAgentId,
            item.createdByUserId ?? item.userId,
          ),
          formattedBody: formatIssueBody(item),
        }));
      const maxSeq = Math.max(
        parseEventSeq(explicitBlocked.cursor),
        parseEventSeq(todoPage.cursor),
      );
      return { bucket, items: sorted, cursor: `evt_${maxSeq}` };
    }

    const filters = { ...baseFilters, limit };
    if (bucket === "ready") {
      filters.status = "todo";
      filters.ready = true;
    } else if (bucket === "leased") {
      filters.status = "in_progress";
    } else if (bucket === "done") {
      filters.status = ["done", "cancelled"];
    } else {
      filters.status = ["todo", "in_progress", "in_review", "blocked", "done"];
    }

    const listed = await client.tasks.list(filters);
    const items = (listed.items ?? []).map((item) => ({
      ...item,
      speaker: resolveSpeakerLabel(
        item.actorProfile,
        null,
        item.assigneeAgentId,
        item.createdByUserId ?? item.userId,
      ),
      formattedBody: formatIssueBody(item),
    }));
    return { bucket, items, cursor: listed.cursor };
  }

  return {
    getState: () => ({
      apiBase: fixedApiBase,
      apiHost: apiHostLabel,
      activeProfile,
      companyOverride,
    }),
    buildClient,
    updateSession,
    readScopedThread,
    buildSessionPayload,
    buildActivityFeed,
    listTasksForBucket,
    invalidateThreadCache,
  };
}
