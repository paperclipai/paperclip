import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CSP_HEADER,
  discoverLocalViewerAuth,
  formatIssueBody,
  isAllowedViewerHost,
  isLoopbackHost,
  loadPaperclipSdk,
  mapWithConcurrency,
  parseEventSeq,
  readJsonBody,
  resolveSpeakerLabel,
  sanitizeProfileInput,
  sendJson,
  serializeError,
  stripRedundantSchemaFences,
  validateViewerRequestSecurity,
} from "./auth-security.mjs";

export {
  discoverLocalViewerAuth,
  formatIssueBody,
  isLoopbackHost,
  loadPaperclipSdk,
  stripRedundantSchemaFences,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const STATIC_ASSETS = new Map([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8", isHtml: true }],
  ["/index.html", { file: "index.html", contentType: "text/html; charset=utf-8", isHtml: true }],
  ["/styles.css", { file: "styles.css", contentType: "text/css; charset=utf-8", isHtml: false }],
  ["/app.js", { file: "app.js", contentType: "text/javascript; charset=utf-8", isHtml: false }],
  ["/render.js", { file: "render.js", contentType: "text/javascript; charset=utf-8", isHtml: false }],
  [
    "/dom-helpers.js",
    { file: "dom-helpers.js", contentType: "text/javascript; charset=utf-8", isHtml: false },
  ],
]);

export async function createChannelsViewerServer(options = {}) {
  const boundHost = (options.host ?? "127.0.0.1").trim();
  const requestedPort = options.port ?? 4310;
  const allowRemote = Boolean(options.allowRemote);

  if (!isLoopbackHost(boundHost) && !allowRemote) {
    throw new Error(
      `Refusing to bind Paperclip Channels Viewer to non-loopback host "${boundHost}" without --allow-remote.`,
    );
  }

  const sdk = await loadPaperclipSdk(options.sdk);
  const csrfToken = options.csrfToken || randomBytes(32).toString("hex");

  const initialDiscovery = discoverLocalViewerAuth({
    apiBase: options.apiBase,
    explicitApiKey: options.apiKey,
    company: options.company,
    profile: options.profile,
    homeDir: options.homeDir,
    cwd: options.cwd,
    env: options.env,
  });

  let activeProfile =
    initialDiscovery.profile !== null ? sanitizeProfileInput(initialDiscovery.profile) : null;
  let companyOverride = initialDiscovery.company ? String(initialDiscovery.company).trim() : null;
  const fixedApiBase = initialDiscovery.apiBase;

  let apiHostLabel = fixedApiBase;
  try {
    apiHostLabel = new URL(fixedApiBase).host;
  } catch {
    // keep raw string
  }

  const threadCache = new Map();
  const MAX_THREAD_CACHE = 200;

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

  function buildClient(reqUrl) {
    const queryAs = reqUrl?.searchParams?.has("as")
      ? sanitizeProfileInput(reqUrl.searchParams.get("as"))
      : activeProfile;
    const queryCompany = reqUrl?.searchParams?.get("company")?.trim() || companyOverride || undefined;
    const client = sdk.paperclip({
      apiBase: fixedApiBase,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(queryCompany ? { company: queryCompany } : {}),
      profile: queryAs,
      ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
    return { client, profile: queryAs, company: queryCompany ?? null };
  }

  async function buildSessionPayload(reqUrl) {
    const { client, profile, company } = buildClient(reqUrl);
    const discovery = discoverLocalViewerAuth({
      apiBase: fixedApiBase,
      explicitApiKey: options.apiKey,
      company: company ?? undefined,
      profile,
      homeDir: options.homeDir,
      cwd: options.cwd,
      env: options.env,
    });
    let whoami = null;
    let whoamiError = null;
    try {
      whoami = await client.whoami();
    } catch (err) {
      whoamiError = serializeError(err).body;
    }
    return {
      csrfToken,
      apiBase: fixedApiBase,
      apiHost: apiHostLabel,
      authSource: discovery.authSource,
      activeProfile: profile,
      companyOverride: company,
      discoveredProfiles: discovery.discoveredProfiles,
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
          limit: 25,
          ...(labels.length > 0 ? { label: labels } : {}),
        });
        return page && page.kind === "channel" ? page : null;
      } catch {
        return null;
      }
    });

    const allThreads = [];
    let maxSeq = 0;
    for (const page of pages) {
      if (!page) continue;
      maxSeq = Math.max(maxSeq, parseEventSeq(page.cursor));
      for (const item of page.items ?? []) {
        maxSeq = Math.max(maxSeq, parseEventSeq(item.cursor));
        allThreads.push(item);
      }
    }

    const threadsWithReplies = [...allThreads]
      .filter((t) => (t.replyCount ?? 0) > 0)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 20);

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
        speaker: resolveSpeakerLabel(item.actorProfile, null, item.assigneeAgentId),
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
          ),
          body: stripRedundantSchemaFences(comment.body, comment.blocks),
          kvLabels: comment.kvLabels ?? {},
          blocks: comment.blocks ?? [],
          createdAt: comment.createdAt,
          cursor: comment.cursor,
        });
      }
    }

    const issueNum = (identifier) => {
      const m = /-(\d+)$/.exec(String(identifier || ""));
      return m ? Number.parseInt(m[1], 10) : 0;
    };
    entries.sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (diff !== 0) return diff;
      if (a.threadId === b.threadId) {
        if (a.kind !== b.kind) return a.kind === "reply" ? -1 : 1;
        return parseEventSeq(b.cursor) - parseEventSeq(a.cursor);
      }
      const idDiff = issueNum(b.identifier) - issueNum(a.identifier);
      return idDiff !== 0 ? idDiff : parseEventSeq(b.cursor) - parseEventSeq(a.cursor);
    });
    return {
      items: entries.slice(0, limit).reverse(),
      channels,
      cursor: maxSeq > 0 ? `evt_${maxSeq}` : null,
    };
  }

  let server;
  const getBoundPort = () => {
    const addr = server?.address();
    return addr && typeof addr === "object" && typeof addr.port === "number"
      ? addr.port
      : requestedPort || null;
  };

  server = createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = reqUrl.pathname;

      if (pathname === "/favicon.ico" && method === "GET") {
        res.writeHead(204, { "X-Content-Type-Options": "nosniff" });
        res.end();
        return;
      }

      if (STATIC_ASSETS.has(pathname) && (method === "GET" || method === "HEAD")) {
        if (!isAllowedViewerHost(req.headers.host, boundHost, getBoundPort())) {
          sendJson(res, 403, {
            code: "invalid_host",
            message: "Rejected request with unexpected Host header.",
          });
          return;
        }
        const asset = STATIC_ASSETS.get(pathname);
        const content = await readFile(path.join(PUBLIC_DIR, asset.file));
        res.writeHead(200, {
          "Content-Type": asset.contentType,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          ...(asset.isHtml ? { "Content-Security-Policy": CSP_HEADER } : {}),
        });
        res.end(method === "HEAD" ? undefined : content);
        return;
      }

      if (!pathname.startsWith("/viewer-api/")) {
        sendJson(res, 404, { code: "not_found", message: `Route not found: ${pathname}` });
        return;
      }

      const sec = validateViewerRequestSecurity(req, {
        boundHost,
        getBoundPort,
        csrfToken,
        requireCsrf: method !== "GET" && method !== "HEAD",
      });
      if (!sec.ok) {
        sendJson(res, sec.status, { code: sec.code, message: sec.message });
        return;
      }

      if (pathname === "/viewer-api/session" && method === "GET") {
        sendJson(res, 200, await buildSessionPayload(reqUrl));
        return;
      }

      if (pathname === "/viewer-api/session" && method === "POST") {
        const body = await readJsonBody(req);
        if ("apiBase" in body || "apiKey" in body) {
          sendJson(res, 400, {
            code: "immutable_endpoint",
            message:
              "apiBase and credentials cannot be mutated over HTTP. Restart paperclip-channels-viewer with --api-base to change servers.",
          });
          return;
        }
        if ("profile" in body) activeProfile = sanitizeProfileInput(body.profile);
        if ("company" in body) {
          companyOverride =
            body.company === null || body.company === undefined
              ? null
              : String(body.company).trim() || null;
        }
        threadCache.clear();
        sendJson(res, 200, await buildSessionPayload(reqUrl));
        return;
      }

      const { client, profile, company } = buildClient(reqUrl);
      const scopeKey = `${company ?? "default"}:${profile ?? "default"}`;

      if (pathname === "/viewer-api/channels" && method === "GET") {
        const prefix = reqUrl.searchParams.get("prefix")?.trim() || undefined;
        sendJson(res, 200, { items: await client.channels.list(prefix) });
        return;
      }

      if (pathname === "/viewer-api/channels" && method === "POST") {
        const body = await readJsonBody(req);
        const channelPath = typeof body.path === "string" ? body.path.trim() : "";
        if (!channelPath) {
          sendJson(res, 400, { code: "validation_error", message: "Channel path is required." });
          return;
        }
        const channel = await client.channels.ensure(channelPath, {
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(body.visibility === "open" || body.visibility === "private"
            ? { visibility: body.visibility }
            : {}),
        });
        sendJson(res, 200, { channel });
        return;
      }

      if (pathname === "/viewer-api/activity" && method === "GET") {
        const labels = reqUrl.searchParams.getAll("label").map((s) => s.trim()).filter(Boolean);
        const rawLimit = Number.parseInt(reqUrl.searchParams.get("limit") || "60", 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 150) : 60;
        sendJson(res, 200, await buildActivityFeed(client, { labels, limit, scopeKey }));
        return;
      }

      if (pathname === "/viewer-api/channels/threads" && method === "GET") {
        const channel = reqUrl.searchParams.get("channel")?.trim() || "";
        if (!channel) {
          sendJson(res, 400, {
            code: "validation_error",
            message: "Query parameter 'channel' is required.",
          });
          return;
        }
        const labels = reqUrl.searchParams.getAll("label").map((s) => s.trim()).filter(Boolean);
        const statuses = reqUrl.searchParams.getAll("status").map((s) => s.trim()).filter(Boolean);
        const rawLimit = Number.parseInt(reqUrl.searchParams.get("limit") || "50", 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
        const page = await client.read(channel, {
          ...(labels.length > 0 ? { label: labels } : {}),
          ...(statuses.length > 0 ? { status: statuses } : {}),
          limit,
        });
        const items = Array.isArray(page.items)
          ? [...page.items]
              .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
              .map((item) => ({
                ...item,
                speaker: resolveSpeakerLabel(item.actorProfile, null, item.assigneeAgentId),
                formattedBody: formatIssueBody(item),
              }))
          : [];
        sendJson(res, 200, {
          kind: "channel",
          channel: page.channel ?? channel,
          items,
          cursor: page.cursor,
        });
        return;
      }

      const threadMatch = /^\/viewer-api\/threads\/([^/]+)$/.exec(pathname);
      if (threadMatch && method === "GET") {
        const rawId = decodeURIComponent(threadMatch[1]);
        const detail = await client.read(rawId);
        if (!detail || detail.kind !== "thread") {
          sendJson(res, 404, { code: "not_found", message: `Thread '${rawId}' not found.` });
          return;
        }
        const issue = detail.issue;
        const comments = (detail.comments ?? [])
          .filter((c) => !c.internal)
          .map((c) => ({
            ...c,
            speaker: resolveSpeakerLabel(c.actorProfile, c.authorType, c.authorAgentId),
            formattedBody: stripRedundantSchemaFences(c.body, c.blocks),
          }));
        sendJson(res, 200, {
          kind: "thread",
          issue: {
            ...issue,
            speaker: resolveSpeakerLabel(issue.actorProfile, null, issue.assigneeAgentId),
            formattedBody: formatIssueBody(issue),
          },
          comments,
          interactions: detail.interactions ?? [],
          cursor: detail.cursor,
        });
        return;
      }

      if (pathname === "/viewer-api/posts" && method === "POST") {
        const body = await readJsonBody(req);
        const channel = typeof body.channel === "string" ? body.channel.trim() : "";
        if (!channel) {
          sendJson(res, 400, { code: "validation_error", message: "Channel is required." });
          return;
        }
        const issue = await client.post(channel, {
          ...(typeof body.text === "string" ? { text: body.text } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(body.labels && typeof body.labels === "object" ? { labels: body.labels } : {}),
          ...(body.schema && typeof body.schema === "object" ? { schema: body.schema } : {}),
          ...(Array.isArray(body.blocks) ? { blocks: body.blocks } : {}),
        });
        invalidateThreadCache(issue.id);
        sendJson(res, 201, { issue });
        return;
      }

      const replyMatch = /^\/viewer-api\/threads\/([^/]+)\/replies$/.exec(pathname);
      if (replyMatch && method === "POST") {
        const rawId = decodeURIComponent(replyMatch[1]);
        const body = await readJsonBody(req);
        const comment = await client.reply(rawId, {
          body:
            typeof body.body === "string"
              ? body.body
              : typeof body.text === "string"
                ? body.text
                : "",
          ...(body.labels && typeof body.labels === "object" ? { labels: body.labels } : {}),
          ...(body.schema && typeof body.schema === "object" ? { schema: body.schema } : {}),
          ...(Array.isArray(body.blocks) ? { blocks: body.blocks } : {}),
          ...(typeof body.after === "string" && body.after.trim()
            ? { after: body.after.trim() }
            : {}),
        });
        invalidateThreadCache(rawId);
        sendJson(res, 201, { comment });
        return;
      }

      const labelsMatch = /^\/viewer-api\/threads\/([^/]+)\/labels$/.exec(pathname);
      if (labelsMatch && method === "PATCH") {
        const rawId = decodeURIComponent(labelsMatch[1]);
        const body = await readJsonBody(req);
        const result = await client.label(rawId, {
          ...(body.set && typeof body.set === "object" ? { set: body.set } : {}),
          ...(Array.isArray(body.unset) ? { unset: body.unset } : {}),
          ...(body.if && typeof body.if === "object" ? { if: body.if } : {}),
          ...(Array.isArray(body.ifUnset) ? { ifUnset: body.ifUnset } : {}),
        });
        invalidateThreadCache(rawId);
        sendJson(res, 200, result);
        return;
      }

      const approveMatch = /^\/viewer-api\/threads\/([^/]+)\/approve$/.exec(pathname);
      if (approveMatch && method === "POST") {
        const rawId = decodeURIComponent(approveMatch[1]);
        const body = await readJsonBody(req);
        const interaction = await client.approve(rawId, {
          ...(typeof body.answer === "string" ? { answer: body.answer } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
          ...(typeof body.interactionId === "string" ? { interactionId: body.interactionId } : {}),
        });
        invalidateThreadCache(rawId);
        sendJson(res, 200, { interaction });
        return;
      }

      const rejectMatch = /^\/viewer-api\/threads\/([^/]+)\/reject$/.exec(pathname);
      if (rejectMatch && method === "POST") {
        const rawId = decodeURIComponent(rejectMatch[1]);
        const body = await readJsonBody(req);
        const interaction = await client.reject(rawId, {
          ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
          ...(typeof body.interactionId === "string" ? { interactionId: body.interactionId } : {}),
        });
        invalidateThreadCache(rawId);
        sendJson(res, 200, { interaction });
        return;
      }

      if (pathname === "/viewer-api/tasks" && method === "GET") {
        const bucket = (reqUrl.searchParams.get("bucket") || "ready").trim().toLowerCase();
        const channel = reqUrl.searchParams.get("channel")?.trim() || undefined;
        const labels = reqUrl.searchParams.getAll("label").map((s) => s.trim()).filter(Boolean);
        const rawLimit = Number.parseInt(reqUrl.searchParams.get("limit") || "60", 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 60;
        const filters = {
          ...(channel ? { channel } : {}),
          ...(labels.length > 0 ? { label: labels } : {}),
          limit,
        };
        if (bucket === "ready") {
          filters.status = "todo";
          filters.ready = true;
        } else if (bucket === "leased") filters.status = "in_progress";
        else if (bucket === "blocked") filters.status = ["todo", "blocked"];
        else if (bucket === "done") filters.status = ["done", "cancelled"];
        else filters.status = ["todo", "in_progress", "blocked", "done"];

        const listed = await client.tasks.list(filters);
        let items = listed.items ?? [];
        if (bucket === "blocked") {
          items = items.filter(
            (t) =>
              t.status === "blocked" ||
              (Array.isArray(t.blockedByIssueIds) && t.blockedByIssueIds.length > 0),
          );
        }
        items = items.map((item) => ({
          ...item,
          speaker: resolveSpeakerLabel(item.actorProfile, null, item.assigneeAgentId),
          formattedBody: formatIssueBody(item),
        }));
        sendJson(res, 200, { bucket, items, cursor: listed.cursor });
        return;
      }

      if (pathname === "/viewer-api/tasks" && method === "POST") {
        const body = await readJsonBody(req);
        const channel = typeof body.channel === "string" ? body.channel.trim() : "";
        if (!channel) {
          sendJson(res, 400, { code: "validation_error", message: "Channel is required." });
          return;
        }
        const issue = await client.tasks.create(channel, {
          ...(typeof body.text === "string" ? { text: body.text } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(typeof body.priority === "string" ? { priority: body.priority } : {}),
          ...(body.labels && typeof body.labels === "object" ? { labels: body.labels } : {}),
          ...(typeof body.resultSchema === "string" && body.resultSchema.trim()
            ? { resultSchema: body.resultSchema.trim() }
            : {}),
          ...(typeof body.for === "string" && body.for.trim() ? { for: body.for.trim() } : {}),
          ...(Array.isArray(body.needs) && body.needs.length > 0 ? { needs: body.needs } : {}),
        });
        invalidateThreadCache(issue.id);
        sendJson(res, 201, { issue });
        return;
      }

      const completeTaskMatch = /^\/viewer-api\/tasks\/([^/]+)\/complete$/.exec(pathname);
      if (completeTaskMatch && method === "POST") {
        const rawId = decodeURIComponent(completeTaskMatch[1]);
        const body = await readJsonBody(req);
        const claimed = await client.tasks.claim(rawId, { lease: "2m" });
        if (!claimed) {
          sendJson(res, 409, {
            code: "task_not_claimable",
            message: `Task '${rawId}' cannot be claimed right now (already leased, blocked, or settled).`,
          });
          return;
        }
        try {
          const completed = await claimed.complete({
            message:
              typeof body.message === "string" && body.message.trim()
                ? body.message.trim()
                : "Completed from channels viewer",
            ...(body.data && typeof body.data === "object" && !Array.isArray(body.data)
              ? { data: body.data }
              : {}),
          });
          invalidateThreadCache(rawId);
          sendJson(res, 200, { issue: completed });
        } catch (err) {
          await claimed.release().catch(() => {});
          throw err;
        }
        return;
      }

      if (pathname === "/viewer-api/events/stream" && method === "GET") {
        const ac = new AbortController();
        const channel = reqUrl.searchParams.get("channel")?.trim() || undefined;
        const issueId = reqUrl.searchParams.get("issueId")?.trim() || undefined;
        const after =
          reqUrl.searchParams.get("after")?.trim() ||
          (typeof req.headers["last-event-id"] === "string"
            ? req.headers["last-event-id"].trim()
            : undefined);
        const labels = reqUrl.searchParams.getAll("label").map((s) => s.trim()).filter(Boolean);

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        });
        res.write(": connected\n\n");

        let closed = false;
        const keepalive = setInterval(() => {
          if (!closed && !res.writableEnded) res.write(": keepalive\n\n");
        }, 20_000);
        keepalive.unref?.();

        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepalive);
          ac.abort();
        };
        req.on("close", cleanup);
        res.on("close", cleanup);

        try {
          const stream = client.events(
            {
              ...(channel ? { channel } : {}),
              ...(issueId ? { issueId } : {}),
              ...(labels.length > 0 ? { label: labels } : {}),
              ...(after ? { after } : {}),
            },
            { signal: ac.signal },
          );
          for await (const ev of stream) {
            if (closed || res.writableEnded) break;
            if (ev.issueId) invalidateThreadCache(ev.issueId);
            res.write(`id: ${ev.cursor}\nevent: board_event\ndata: ${JSON.stringify(ev)}\n\n`);
          }
        } catch (err) {
          if (!closed && !res.writableEnded) {
            res.write(`event: stream_error\ndata: ${JSON.stringify(serializeError(err).body)}\n\n`);
          }
        } finally {
          cleanup();
          if (!res.writableEnded) res.end();
        }
        return;
      }

      sendJson(res, 404, { code: "not_found", message: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        const serialized = serializeError(err);
        sendJson(res, serialized.status, serialized.body);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return {
    server,
    csrfToken,
    getState() {
      return {
        apiBase: fixedApiBase,
        apiHost: apiHostLabel,
        boundHost,
        boundPort: getBoundPort(),
        activeProfile,
        companyOverride,
      };
    },
    async listen(port = requestedPort, host = boundHost) {
      if (!isLoopbackHost(host) && !allowRemote) {
        throw new Error(
          `Refusing to bind Paperclip Channels Viewer to non-loopback host "${host}" without --allow-remote.`,
        );
      }
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      return { host, port: actualPort, url: `http://${urlHost}:${actualPort}` };
    },
    async close() {
      if (!server.listening) return;
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
