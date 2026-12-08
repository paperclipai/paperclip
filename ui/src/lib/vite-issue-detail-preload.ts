import type { Plugin } from "vite";
import {
  EARLY_CHAT_BOOTSTRAP_GLOBAL,
  EARLY_MINE_BOOTSTRAP_GLOBAL,
  TASK_COLLECTION_PAINTED_EVENT,
} from "./issue-detail-preload-events";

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
          const minePrefix = (pathname, search) => {
            const parts = pathname.split("/").filter(Boolean);
            if (parts.length < 2) return null;
            const prefix = parts[0];
            const second = parts[1];
            if (second === "inbox") {
              return parts.length === 2 || (parts.length === 3 && parts[2] === "mine") ? prefix : null;
            }
            if (parts.length === 2 && (second === "issues" || second === "tasks")) {
              const raw = (search || "").replace(/^\\?/, "");
              if (!raw) return prefix;
              let view = null;
              let hasOrgParam = false;
              const orgKeys = { q: 1, status: 1, priority: 1, assignee: 1, label: 1, project: 1, workspace: 1, workspaceId: 1, origin: 1, sortField: 1, sortDir: 1 };
              try {
                for (const part of raw.split("&")) {
                  if (!part) continue;
                  const eq = part.indexOf("=");
                  const key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
                  const val = eq === -1 ? "" : decodeURIComponent(part.slice(eq + 1).replace(/\\+/g, " "));
                  if (key === "view") {
                    if (view === null) view = val;
                  } else if (orgKeys[key] && val) {
                    hasOrgParam = true;
                  }
                }
              } catch {
                return null;
              }
              if (view === "mine" || view === "inbox") return prefix;
              if (view !== null) return null;
              return hasOrgParam ? null : prefix;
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
