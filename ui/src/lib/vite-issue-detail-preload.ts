import type { Plugin } from "vite";
import {
  EARLY_CHAT_BOOTSTRAP_GLOBAL,
  EARLY_MINE_BOOTSTRAP_GLOBAL,
  TASK_COLLECTION_PAINTED_EVENT,
} from "./issue-detail-preload-events";
import {
  COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX,
  COORDINATOR_TASK_VIEW_V2_PREFIX,
  DEFAULT_TASK_VIEW,
  ORGANIZATION_SCOPED_PARAMS,
  SELECTED_COMPANY_STORAGE_KEY,
  TASK_LAST_VIEW_KEY,
  TASK_VIEW_KEYS,
  TASK_VIEW_PARAM,
} from "./task-views";

export function preloadIssueDetail(): Plugin {
  return {
    name: "paperclip-preload-issue-detail",
    apply: "build",
    transformIndexHtml(_html, { bundle }) {
      const issueDetail = Object.values(bundle ?? {}).find((chunk) =>
        chunk.type === "chunk" && chunk.moduleIds.some((id) => id.endsWith("/src/pages/IssueDetail.tsx")),
      );
      if (!issueDetail) return [];
      const agentChat = Object.values(bundle ?? {}).find((chunk) =>
        chunk.type === "chunk" && chunk.moduleIds.some((id) => id.endsWith("/src/pages/AgentChat.tsx")),
      );
      const issuesCollection = Object.values(bundle ?? {}).find((chunk) =>
        chunk.type === "chunk" && chunk.moduleIds.some((id) => id.endsWith("/src/pages/Issues.tsx")),
      );
      const inboxCollection = Object.values(bundle ?? {}).find((chunk) =>
        chunk.type === "chunk" && chunk.moduleIds.some((id) => id.endsWith("/src/pages/Inbox.tsx")),
      );
      const chunks = new Map(Object.values(bundle ?? {}).filter(chunk => chunk.type === "chunk").map(chunk => [chunk.fileName, chunk]));
      const collectDependencies = (rootFileName: string) => {
        const deps = new Set<string>();
        const visit = (fileName: string) => {
          if (!chunks.has(fileName) || deps.has(fileName)) return;
          deps.add(fileName);
          for (const imported of chunks.get(fileName)?.imports ?? []) visit(imported);
        };
        visit(rootFileName);
        return [...deps].map(fileName => `/${fileName}`);
      };
      const issueDependencies = collectDependencies(issueDetail.fileName);
      const chatDependencies = agentChat
        ? [...new Set([...collectDependencies(agentChat.fileName), ...issueDependencies])]
        : issueDependencies;
      const issuesCollectionDependencies = issuesCollection ? collectDependencies(issuesCollection.fileName) : [];
      const inboxCollectionDependencies = inboxCollection ? collectDependencies(inboxCollection.fileName) : [];
      return [{
        tag: "script",
        injectTo: "head-prepend",
        children: `(() => {
          const detailRoute = pathname => {
            const parts = pathname.split("/").filter(Boolean);
            const route = parts.length === 3 ? parts[1] : parts.length === 2 ? parts[0] : null;
            if (route === "chats") return "chats";
            if (route === "issues" && !["all", "active", "backlog", "done", "recent"].includes(parts[parts.length - 1])) return "issues";
            return null;
          };
          const collectionRoute = pathname => {
            const parts = pathname.split("/").filter(Boolean);
            const second = parts.length >= 2 ? parts[1] : null;
            const first = parts[0] ?? null;
            if (first === "inbox" || second === "inbox") return "inbox";
            if ((parts.length === 1 && (first === "issues" || first === "tasks")) || (parts.length === 2 && (second === "issues" || second === "tasks"))) return "issues_collection";
            if (parts.length === 3 && second === "issues" && ["all", "active", "backlog", "done", "recent"].includes(parts[2])) return "issues_collection";
            return null;
          };
          const orgScopedParams = ${JSON.stringify(ORGANIZATION_SCOPED_PARAMS)};
          const taskViewKeys = new Set(${JSON.stringify(TASK_VIEW_KEYS)});
          const normalizeViewKey = value => typeof value === "string" && taskViewKeys.has(value) ? value : null;
          const mapLegacyCoordinatorView = value => {
            if (value === "inbox") return "mine";
            if (value === "blocked") return "needs_attention";
            if (value === "unread" || value === "all") return value;
            return null;
          };
          const storedBareIssuesView = () => {
            try {
              const storage = typeof localStorage !== "undefined" ? localStorage : window.localStorage;
              if (!storage || typeof storage.getItem !== "function") return ${JSON.stringify(DEFAULT_TASK_VIEW)};
              const targetCompanyId = storage.getItem(${JSON.stringify(SELECTED_COMPANY_STORAGE_KEY)}) || null;
              if (typeof storage.length === "number" && typeof storage.key === "function") {
                const v2Prefix = "[\\"" + ${JSON.stringify(COORDINATOR_TASK_VIEW_V2_PREFIX)} + "\\",";
                const matchedV2 = new Set();
                for (let i = 0; i < storage.length; i += 1) {
                  const key = storage.key(i);
                  if (!key || !key.startsWith(v2Prefix)) continue;
                  try {
                    const parsed = JSON.parse(key);
                    if (Array.isArray(parsed) && parsed[0] === ${JSON.stringify(COORDINATOR_TASK_VIEW_V2_PREFIX)} && (!targetCompanyId || parsed[1] === targetCompanyId)) {
                      const view = normalizeViewKey(storage.getItem(key));
                      if (view) matchedV2.add(view);
                    }
                  } catch {}
                }
                if (matchedV2.size === 1) return [...matchedV2][0];
                if (matchedV2.size > 1) return ${JSON.stringify(DEFAULT_TASK_VIEW)};
                const matchedV1 = new Set();
                for (let i = 0; i < storage.length; i += 1) {
                  const key = storage.key(i);
                  if (!key || !key.startsWith(${JSON.stringify(COORDINATOR_LEGACY_TASK_LIST_VIEW_PREFIX)})) continue;
                  const view = mapLegacyCoordinatorView(storage.getItem(key));
                  if (view) matchedV1.add(view);
                }
                if (matchedV1.size === 1) return [...matchedV1][0];
                if (matchedV1.size > 1) return ${JSON.stringify(DEFAULT_TASK_VIEW)};
              }
              return normalizeViewKey(storage.getItem(${JSON.stringify(TASK_LAST_VIEW_KEY)})) ?? ${JSON.stringify(DEFAULT_TASK_VIEW)};
            } catch {
              return ${JSON.stringify(DEFAULT_TASK_VIEW)};
            }
          };
          const minePrefix = (pathname, search) => {
            const parts = pathname.split("/").filter(Boolean);
            if (parts.length < 2) return null;
            const prefix = parts[0];
            const second = parts[1];
            if (second === "inbox") {
              return parts.length === 2 || (parts.length === 3 && parts[2] === "mine") ? prefix : null;
            }
            if (parts.length === 2 && (second === "issues" || second === "tasks")) {
              try {
                const params = new URLSearchParams(search || "");
                const view = params.get(${JSON.stringify(TASK_VIEW_PARAM)});
                if (view === "mine" || view === "inbox") return prefix;
                if (view !== null) return null;
                if (orgScopedParams.some(param => (params.get(param) ?? "").length > 0)) return null;
                return storedBareIssuesView() === "mine" ? prefix : null;
              } catch {
                return null;
              }
            }
            return null;
          };
          const append = href => {
            const link = document.createElement("link");
            link.rel = "modulepreload";
            link.href = href;
            link.crossOrigin = "";
            document.head.appendChild(link);
          };
          let requested = false;
          const preload = (speculative = false, kind = "issues") => {
            if (requested) return;
            requested = true;
            if (speculative) {
              void fetch(${JSON.stringify(`/${issueDetail.fileName}`)}, { credentials: "same-origin", cache: "force-cache", priority: "low" }).then(async response => {
                await response.arrayBuffer();
                if (response.ok && response.headers.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "immutable")) append(${JSON.stringify(`/${issueDetail.fileName}`)});
              }).catch(() => {});
              return;
            }
            for (const href of kind === "chats" ? ${JSON.stringify(chatDependencies)} : ${JSON.stringify(issueDependencies)}) append(href);
          };
          const currentRoute = detailRoute(location.pathname);
          if (currentRoute) {
            preload(false, currentRoute);
            // A hard load of a task starts the chat's first-frame data now, in
            // parallel with the app's JavaScript; the page adopts this answer.
            const parts = location.pathname.split("/").filter(Boolean);
            const ref = parts[parts.length - 1];
            if (parts[parts.length - 2] === "issues" && ref) {
              window[${JSON.stringify(EARLY_CHAT_BOOTSTRAP_GLOBAL)}] = {
                ref: decodeURIComponent(ref),
                startedAt: Date.now(),
                promise: fetch("/api/issues/" + ref + "/chat-bootstrap", { credentials: "include", headers: { Accept: "application/json" } })
                  .then(response => response.ok ? response.json() : null)
                  .catch(() => null),
              };
            }
          } else {
            const currentCollection = collectionRoute(location.pathname);
            if (currentCollection === "inbox") {
              for (const href of ${JSON.stringify(inboxCollectionDependencies)}) append(href);
            } else if (currentCollection === "issues_collection") {
              for (const href of ${JSON.stringify(issuesCollectionDependencies)}) append(href);
            }
            const prefix = minePrefix(location.pathname, location.search);
            if (prefix) {
              // A hard load of Mine starts the snapshot fetch in parallel with
              // downloading and evaluating the app's JavaScript.
              try {
                const decodedPrefix = decodeURIComponent(prefix);
                if (decodedPrefix && !decodedPrefix.includes("/")) {
                  window[${JSON.stringify(EARLY_MINE_BOOTSTRAP_GLOBAL)}] = {
                    prefix: decodedPrefix.toUpperCase(),
                    startedAt: Date.now(),
                    promise: fetch("/api/companies/by-prefix/" + encodeURIComponent(decodedPrefix) + "/inbox/mine", {
                      credentials: "include",
                      headers: { Accept: "application/json" },
                    })
                      .then(response => response.ok ? response.json() : null)
                      .catch(() => null),
                  };
                }
              } catch {}
            }
          }
          window.addEventListener(${JSON.stringify(TASK_COLLECTION_PAINTED_EVENT)}, () => preload(true), { once: true });
          const onIntent = event => {
            const link = event.target.closest?.("a[href]");
            if (link?.origin === location.origin && detailRoute(link.pathname)) preload(true);
          };
          document.addEventListener("pointerover", onIntent, { passive: true });
          document.addEventListener("pointerdown", onIntent, { passive: true });
          document.addEventListener("focusin", onIntent);
        })();`,
      }];
    },
  };
}
