import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { preloadIssueDetail } from "./vite-issue-detail-preload";
import {
  EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL,
  EARLY_CHAT_BOOTSTRAP_GLOBAL,
  EARLY_HEALTH_BOOTSTRAP_GLOBAL,
  EARLY_MINE_BOOTSTRAP_GLOBAL,
  EARLY_SESSION_BOOTSTRAP_GLOBAL,
  TASK_COLLECTION_PAINTED_EVENT,
} from "./issue-detail-preload-events";
import {
  TASKS_BARE_ROUTE_CONTEXT_KEY,
  extractLikelyMineCompanyPrefix,
} from "./task-views";

function makeMockStorage(entries: Record<string, string>) {
  const keys = Object.keys(entries);
  return {
    length: keys.length,
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => (Object.prototype.hasOwnProperty.call(entries, key) ? entries[key]! : null),
  };
}

function bootstrap(
  pathname: string,
  imports: Record<string, string[]> = {},
  responseOk = true,
  cacheControl = "public, max-age=31536000, immutable",
  search = "",
  storageEntries?: Record<string, string>,
) {
  const hook = preloadIssueDetail().transformIndexHtml;
  if (typeof hook !== "function") throw new Error("Missing HTML transform");
  const tags = hook.call({} as never, "", { bundle: { detail: {
    type: "chunk", fileName: "assets/issue-detail-fixture.js", moduleIds: ["/app/src/pages/IssueDetail.tsx"],
    imports: imports["assets/issue-detail-fixture.js"] ?? [],
  }, ...Object.fromEntries(Object.entries(imports).filter(([fileName]) => fileName !== "assets/issue-detail-fixture.js").map(([fileName, dependencies]) => [fileName, {
    type: "chunk", fileName, moduleIds: [], imports: dependencies,
  }])) } } as never) as { tag: string; children: string }[];
  const links: { rel: string; href: string; crossOrigin: string }[] = [];
  const fetches: unknown[][] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const mockStorage = storageEntries ? makeMockStorage(storageEntries) : undefined;
  const win: Record<string, unknown> = {
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    ...(mockStorage ? { localStorage: mockStorage } : {}),
  };
  runInNewContext(tags[0].children, {
    URLSearchParams,
    ...(mockStorage ? { localStorage: mockStorage } : {}),
    location: { pathname, search, origin: "https://board.example" },
    fetch: (...args: unknown[]) => {
      fetches.push(args);
      return Promise.resolve({
        ok: responseOk,
        headers: { get: () => cacheControl },
        json: () => Promise.resolve(null),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      });
    },
    window: win,
    document: {
      createElement: () => ({}),
      head: { appendChild: (link: typeof links[number]) => links.push(link) },
      addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    },
  });
  return { win, links, fetches, painted: () => listeners.get(TASK_COLLECTION_PAINTED_EVENT)!({}), intent: (type: string, pathname: string, origin = "https://board.example") => {
    listeners.get(type)!({ target: { closest: () => ({ pathname, origin }) } });
  } };
}

it.each(["/PAP/issues/PAP-1", "/PAP/issues/PAP-1/", "/issues/PAP-1", "/PAP/chats/helper"])("preloads a direct conversation at %s", pathname => {
  expect(bootstrap(pathname).links).toEqual([{ rel: "modulepreload", href: "/assets/issue-detail-fixture.js", crossOrigin: "" }]);
});

it.each(["/PAP/issues", "/PAP/inbox", "/PAP/inbox/mine", "/PAP/chats", "/PAP/issues/all", "/PAP/issues/active", "/PAP/issues/backlog", "/PAP/issues/done", "/PAP/issues/recent", "/issues", "/auth"])("leaves task detail out of %s startup", pathname => {
  expect(bootstrap(pathname).links).toEqual([]);
});

it.each(["pointerover", "pointerdown", "focusin"])("preloads once on same-origin task or chat %s intent", type => {
  const page = bootstrap("/PAP/inbox/mine");
  const codeFetches = () => page.fetches.filter(([url]) => String(url).startsWith("/assets/"));
  page.intent(type, "/PAP/issues");
  page.intent(type, "/PAP/issues/PAP-1", "https://other.example");
  expect(page.links).toEqual([]);
  expect(codeFetches()).toEqual([]);
  page.intent(type, "/PAP/issues/PAP-1");
  page.intent(type, "/PAP/chats/helper");
  expect(page.links).toEqual([]);
  expect(codeFetches()).toEqual([["/assets/issue-detail-fixture.js", { credentials: "same-origin", cache: "force-cache", priority: "low" }]]);
});

it("does not add a preload when the build has no task-detail chunk", () => {
  const hook = preloadIssueDetail().transformIndexHtml;
  if (typeof hook !== "function") throw new Error("Missing HTML transform");
  expect(hook.call({} as never, "", { bundle: {} } as never)).toEqual([]);
});

it("warms code after a collection paints without executing it or repeating the fetch", () => {
  const page = bootstrap("/PAP/issues");
  const codeFetches = () => page.fetches.filter(([url]) => String(url).startsWith("/assets/"));
  expect(codeFetches()).toEqual([]);
  page.painted();
  page.intent("focusin", "/PAP/issues/PAP-1");
  expect(page.links).toEqual([]);
  expect(codeFetches()).toHaveLength(1);
});

it("preloads direct-task dependencies once, including cycles without external imports", () => {
  const page = bootstrap("/PAP/issues/PAP-1", {
    "assets/issue-detail-fixture.js": ["assets/shared.js"],
    "assets/shared.js": ["assets/nested.js", "assets/issue-detail-fixture.js", "external"],
    "assets/nested.js": [],
  });
  expect(page.links.map(link => link.href)).toEqual(["/assets/issue-detail-fixture.js", "/assets/shared.js", "/assets/nested.js"]);
});

it.each([[true, "public, max-age=31536000, immutable", 1], [false, "public, max-age=31536000, immutable", 0], [true, "no-cache", 0]] as const)("compiles warmed code only after a successful immutable response (%s, %s)", async (ok, cacheControl, linkCount) => {
  const page = bootstrap("/PAP/issues", {}, ok, cacheControl);
  page.painted();
  await new Promise(resolve => setImmediate(resolve));
  expect(page.links).toHaveLength(linkCount);
  expect(page.fetches.filter(([url]) => String(url).startsWith("/assets/"))).toHaveLength(1);
});

it.each([
  ["/ACME/issues", "?view=mine", "ACME"],
  ["/ACME/issues", "?view=inbox", "ACME"],
  ["/ACME/inbox", "", "ACME"],
  ["/ACME/inbox/mine", "", "ACME"],
  ["/acme/issues", "?view=mine", "ACME"],
])("starts the early Mine snapshot fetch on a hard load of explicit Mine route %s%s", (pathname, search, expectedPrefix) => {
  const page = bootstrap(pathname, {}, true, "public, max-age=31536000, immutable", search, { "paperclip:tasks:last-view": "all" });
  const rawPrefix = extractLikelyMineCompanyPrefix(pathname, search, { storage: makeMockStorage({ "paperclip:tasks:last-view": "all" }) });
  expect(rawPrefix).toBe(pathname.split("/").filter(Boolean)[0]);
  expect(page.fetches).toContainEqual([
    `/api/companies/by-prefix/${encodeURIComponent(rawPrefix!)}/inbox/mine`,
    { credentials: "include", headers: { Accept: "application/json" } },
  ]);
  expect(page.win[EARLY_MINE_BOOTSTRAP_GLOBAL]).toMatchObject({ prefix: expectedPrefix });
});

const STREAMLINED_MINE_STORAGE = {
  [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "streamlined" }),
  "paperclip:tasks:last-view": "mine",
};
const COORDINATOR_MINE_STORAGE = {
  [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "coordinator" }),
  "paperclip.selectedCompanyId": "comp-1",
  [JSON.stringify(["paperclip:coordinator-task-view:v2", "comp-1", "user-1"])]: "mine",
};

it.each([
  ["/ACME/issues", "", STREAMLINED_MINE_STORAGE],
  ["/ACME/tasks", "", COORDINATOR_MINE_STORAGE],
  ["/ACME/issues", "?status=todo", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "", {
    [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "coordinator" }),
    "paperclip.selectedCompanyId": "comp-1",
  }],
  ["/ACME/issues", "", {
    [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "streamlined" }),
  }],
  ["/ACME/issues", "", {
    [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "coordinator" }),
    "paperclip:task-list-view:v1:coordinator:user-1": "inbox",
  }],
])("starts the early Mine snapshot fetch on bare %s%s when active workspace stored view resolves to Mine", (pathname, search, storageEntries) => {
  const rawPrefix = extractLikelyMineCompanyPrefix(pathname, search, { storage: makeMockStorage(storageEntries) });
  expect(rawPrefix).toBe("ACME");
  const page = bootstrap(pathname, {}, true, "public, max-age=31536000, immutable", search, storageEntries);
  expect(page.fetches).toContainEqual([
    "/api/companies/by-prefix/ACME/inbox/mine",
    { credentials: "include", headers: { Accept: "application/json" } },
  ]);
  expect(page.win[EARLY_MINE_BOOTSTRAP_GLOBAL]).toMatchObject({ prefix: "ACME" });
});

it.each([
  ["/ACME/issues", "", undefined],
  ["/ACME/issues", "", { "paperclip:tasks:last-view": "all" }],
  ["/ACME/issues", "", { "paperclip:tasks:last-view": "mine" }],
  ["/ACME/issues", "?status=todo", undefined],
  ["/ACME/issues", "?status=todo", COORDINATOR_MINE_STORAGE],
  ["/ACME/issues", "?workspaceId=ws-1", COORDINATOR_MINE_STORAGE],
  ["/ACME/issues", "?label=bug", COORDINATOR_MINE_STORAGE],
  ["/ACME/issues", "?sortField=updated", COORDINATOR_MINE_STORAGE],
  ["/ACME/tasks", "", undefined],
  ["/ACME/issues", "", {
    [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "streamlined" }),
    "paperclip.selectedCompanyId": "comp-1",
    [JSON.stringify(["paperclip:coordinator-task-view:v2", "comp-1", "user-1"])]: "mine",
    "paperclip:tasks:last-view": "all",
  }],
  ["/ACME/issues", "", {
    [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "organization" }),
    "paperclip.selectedCompanyId": "comp-1",
    [JSON.stringify(["paperclip:coordinator-task-view:v2", "comp-1", "user-1"])]: "mine",
    "paperclip:tasks:last-view": "mine",
  }],
  ["/ACME/issues", "", {
    [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "coordinator" }),
    "paperclip.selectedCompanyId": "comp-1",
    [JSON.stringify(["paperclip:coordinator-task-view:v2", "comp-1", "user-1"])]: "all",
    "paperclip:tasks:last-view": "mine",
  }],
  ["/ACME/issues", "?view=all", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?assignee=agent-1", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?workspace=ws-1", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?participantAgentId=agent-1", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?originKind=routine_execution", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?q=latency", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?updated=7d", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?updatedFrom=2026-01-01", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?updatedTo=2026-01-31", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues", "?updated=7d", COORDINATOR_MINE_STORAGE],
  ["/ACME/inbox/unread", "", STREAMLINED_MINE_STORAGE],
  ["/ACME/issues/ACME-1", "", STREAMLINED_MINE_STORAGE],
  ["/issues", "", STREAMLINED_MINE_STORAGE],
])("does not start the early Mine snapshot fetch on %s%s", (pathname, search, storageEntries) => {
  const storage = storageEntries ? makeMockStorage(storageEntries) : makeMockStorage({});
  expect(extractLikelyMineCompanyPrefix(pathname, search, { storage })).toBeNull();
  const page = bootstrap(pathname, {}, true, "public, max-age=31536000, immutable", search, storageEntries);
  expect(page.fetches.filter(([url]) => String(url).includes("/inbox/mine"))).toEqual([]);
  expect(page.win[EARLY_MINE_BOOTSTRAP_GLOBAL]).toBeUndefined();
});

it.each([["/PAP/issues/PAP-1", "PAP-1"], ["/issues/PAP-1/", "PAP-1"]])("starts the chat's first-frame data on a hard load of %s", (pathname, ref) => {
  const page = bootstrap(pathname);
  expect(page.fetches).toContainEqual([`/api/issues/${ref}/chat-bootstrap`, { credentials: "include", headers: { Accept: "application/json" } }]);
  expect(page.win[EARLY_CHAT_BOOTSTRAP_GLOBAL]).toMatchObject({ ref });
});

it.each(["/PAP/chats/helper", "/PAP/issues", "/PAP/issues/all", "/PAP/inbox/mine"])("does not fetch task chat-bootstrap on a hard load of %s", pathname => {
  const page = bootstrap(pathname);
  expect(page.fetches.filter(([url]) => String(url).includes("chat-bootstrap"))).toEqual([]);
  expect(page.win[EARLY_CHAT_BOOTSTRAP_GLOBAL]).toBeUndefined();
});

it.each([
  ["/PAP/chats/codie", "PAP", "codie", "/api/companies/by-prefix/PAP/chats/codie/bootstrap"],
  ["/pap/chats/codie/", "PAP", "codie", "/api/companies/by-prefix/pap/chats/codie/bootstrap"],
  ["/PAP/chats/agent%20name", "PAP", "agent name", "/api/companies/by-prefix/PAP/chats/agent%20name/bootstrap"],
])("starts the early agent chat bootstrap on a hard load of %s", (pathname, expectedPrefix, expectedAgentRef, expectedUrl) => {
  const page = bootstrap(pathname);
  expect(page.fetches).toContainEqual([
    expectedUrl,
    { credentials: "include", headers: { Accept: "application/json" } },
  ]);
  expect(page.win[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL]).toMatchObject({
    prefix: expectedPrefix,
    agentRef: expectedAgentRef,
  });
});

it.each([
  "/chats/codie",
  "/PAP/chats",
  "/PAP/issues/PAP-1",
  "/PAP/inbox/mine",
  "/PAP/chats/a%2Fb",
  "/P%2FAP/chats/codie",
])("does not start the early agent chat bootstrap on %s", (pathname) => {
  const page = bootstrap(pathname);
  expect(page.fetches.filter(([url]) => String(url).includes("/chats/") && String(url).endsWith("/bootstrap"))).toEqual([]);
  expect(page.win[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL]).toBeUndefined();
});

it("preloads the AgentChat chunk alongside IssueDetail on a hard load of /chats/:ref", () => {
  const hook = preloadIssueDetail().transformIndexHtml;
  if (typeof hook !== "function") throw new Error("Missing HTML transform");
  const tags = hook.call({} as never, "", {
    bundle: {
      detail: { type: "chunk", fileName: "assets/issue-detail-fixture.js", moduleIds: ["/app/src/pages/IssueDetail.tsx"], imports: ["assets/shared.js"] },
      chat: { type: "chunk", fileName: "assets/agent-chat-fixture.js", moduleIds: ["/app/src/pages/AgentChat.tsx"], imports: ["assets/issue-detail-fixture.js"] },
      shared: { type: "chunk", fileName: "assets/shared.js", moduleIds: [], imports: [] },
    },
  } as never) as { tag: string; children: string }[];
  const run = (pathname: string) => {
    const links: { rel: string; href: string; crossOrigin: string }[] = [];
    runInNewContext(tags[0].children, {
      URLSearchParams,
      location: { pathname, origin: "https://board.example" },
      fetch: () => Promise.resolve({ ok: true, headers: { get: () => "" }, json: () => Promise.resolve(null), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }),
      window: { addEventListener: () => {} },
      document: { createElement: () => ({}), head: { appendChild: (link: typeof links[number]) => links.push(link) }, addEventListener: () => {} },
    });
    return links.map((link) => link.href);
  };
  expect(run("/PAP/chats/codie")).toEqual(["/assets/agent-chat-fixture.js", "/assets/issue-detail-fixture.js", "/assets/shared.js"]);
  expect(run("/PAP/issues/PAP-1")).toEqual(["/assets/issue-detail-fixture.js", "/assets/shared.js"]);
});

it.each(["/ACME/chats/helper", "/ACME/issues/ACME-1", "/ACME/issues", "/ACME/inbox/mine"])(
  "starts early /api/health and /api/auth/get-session fetches on a hard load of %s",
  (pathname) => {
    const page = bootstrap(pathname);
    expect(page.fetches).toContainEqual([
      "/api/health",
      { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store" },
    ]);
    expect(page.fetches).toContainEqual([
      "/api/auth/get-session",
      { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store" },
    ]);
    expect(page.win[EARLY_HEALTH_BOOTSTRAP_GLOBAL]).toMatchObject({ startedAt: expect.any(Number) });
    expect(page.win[EARLY_SESSION_BOOTSTRAP_GLOBAL]).toMatchObject({ startedAt: expect.any(Number) });
  },
);

it("does not start early shell health/session fetches on /auth", () => {
  const page = bootstrap("/auth");
  expect(page.fetches.filter(([url]) => url === "/api/health" || url === "/api/auth/get-session")).toEqual([]);
  expect(page.win[EARLY_HEALTH_BOOTSTRAP_GLOBAL]).toBeUndefined();
  expect(page.win[EARLY_SESSION_BOOTSTRAP_GLOBAL]).toBeUndefined();
});

it("preloads the Issues and Inbox collection chunks on hard loads without preloading task detail", () => {
  const hook = preloadIssueDetail().transformIndexHtml;
  if (typeof hook !== "function") throw new Error("Missing HTML transform");
  const tags = hook.call({} as never, "", {
    bundle: {
      detail: { type: "chunk", fileName: "assets/issue-detail-fixture.js", moduleIds: ["/app/src/pages/IssueDetail.tsx"], imports: ["assets/shared.js"] },
      issues: { type: "chunk", fileName: "assets/issues-fixture.js", moduleIds: ["/app/src/pages/Issues.tsx"], imports: ["assets/inbox-fixture.js"] },
      inbox: { type: "chunk", fileName: "assets/inbox-fixture.js", moduleIds: ["/app/src/pages/Inbox.tsx"], imports: ["assets/shared.js"] },
      shared: { type: "chunk", fileName: "assets/shared.js", moduleIds: [], imports: [] },
    },
  } as never) as { tag: string; children: string }[];
  const run = (pathname: string) => {
    const links: { rel: string; href: string; crossOrigin: string }[] = [];
    runInNewContext(tags[0].children, {
      URLSearchParams,
      location: { pathname, origin: "https://board.example" },
      fetch: () => Promise.resolve({ ok: true, headers: { get: () => "" }, json: () => Promise.resolve(null), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }),
      window: { addEventListener: () => {} },
      document: { createElement: () => ({}), head: { appendChild: (link: typeof links[number]) => links.push(link) }, addEventListener: () => {} },
    });
    return links.map((link) => link.href);
  };
  expect(run("/PAP/issues")).toEqual(["/assets/issues-fixture.js", "/assets/inbox-fixture.js", "/assets/shared.js"]);
  expect(run("/PAP/tasks")).toEqual(["/assets/issues-fixture.js", "/assets/inbox-fixture.js", "/assets/shared.js"]);
  expect(run("/PAP/inbox/mine")).toEqual(["/assets/inbox-fixture.js", "/assets/shared.js"]);
  expect(run("/PAP/issues/PAP-1")).toEqual(["/assets/issue-detail-fixture.js", "/assets/shared.js"]);
});

it("excludes lazy-only editor chunks (MarkdownEditor, CodeMirror, Lexical) and their transitive deps from head modulepreload", () => {
  const hook = preloadIssueDetail().transformIndexHtml;
  if (typeof hook !== "function") throw new Error("Missing HTML transform");
  const tags = hook.call({} as never, "", {
    bundle: {
      detail: {
        type: "chunk",
        fileName: "assets/issue-detail-fixture.js",
        moduleIds: ["/app/src/pages/IssueDetail.tsx"],
        imports: ["assets/shared.js", "assets/MarkdownEditor-abc123.js", "assets/lexical-vendor-def456.js"],
      },
      chat: {
        type: "chunk",
        fileName: "assets/agent-chat-fixture.js",
        moduleIds: ["/app/src/pages/AgentChat.tsx"],
        imports: ["assets/issue-detail-fixture.js", "assets/CodeMirror-ghi789.js", "assets/editor-dep-chunk.js"],
      },
      shared: { type: "chunk", fileName: "assets/shared.js", moduleIds: [], imports: [] },
      markdownEditor: {
        type: "chunk",
        fileName: "assets/MarkdownEditor-abc123.js",
        moduleIds: ["/app/src/components/MarkdownEditor.tsx"],
        imports: ["assets/editor-transitive-only.js"],
      },
      editorTransitiveOnly: {
        type: "chunk",
        fileName: "assets/editor-transitive-only.js",
        moduleIds: [],
        imports: [],
      },
      codeMirror: {
        type: "chunk",
        fileName: "assets/CodeMirror-ghi789.js",
        moduleIds: ["/app/node_modules/@codemirror/view/dist/index.js"],
        imports: [],
      },
      lexicalVendor: {
        type: "chunk",
        fileName: "assets/lexical-vendor-def456.js",
        moduleIds: ["/app/node_modules/@lexical/rich-text/index.mjs"],
        imports: [],
      },
      editorDepChunk: {
        type: "chunk",
        fileName: "assets/editor-dep-chunk.js",
        moduleIds: ["/app/node_modules/@mdxeditor/editor/dist/index.js"],
        imports: [],
      },
    },
  } as never) as { tag: string; children: string }[];
  const run = (pathname: string) => {
    const links: { rel: string; href: string; crossOrigin: string }[] = [];
    runInNewContext(tags[0].children, {
      URLSearchParams,
      location: { pathname, origin: "https://board.example" },
      fetch: () => Promise.resolve({ ok: true, headers: { get: () => "" }, json: () => Promise.resolve(null), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }),
      window: { addEventListener: () => {} },
      document: { createElement: () => ({}), head: { appendChild: (link: typeof links[number]) => links.push(link) }, addEventListener: () => {} },
    });
    return links.map((link) => link.href);
  };
  expect(run("/ACME/chats/helper")).toEqual([
    "/assets/agent-chat-fixture.js",
    "/assets/issue-detail-fixture.js",
    "/assets/shared.js",
  ]);
  expect(run("/ACME/issues/ACME-1")).toEqual([
    "/assets/issue-detail-fixture.js",
    "/assets/shared.js",
  ]);
});

it("preserves 401 and 403 HTTP status markers on early agent-chat bootstrap responses while turning other non-ok statuses into null", async () => {
  const hook = preloadIssueDetail().transformIndexHtml;
  if (typeof hook !== "function") throw new Error("Missing HTML transform");
  const tags = hook.call({} as never, "", {
    bundle: {
      detail: { type: "chunk", fileName: "assets/issue-detail-fixture.js", moduleIds: ["/app/src/pages/IssueDetail.tsx"], imports: [] },
      chat: { type: "chunk", fileName: "assets/agent-chat-fixture.js", moduleIds: ["/app/src/pages/AgentChat.tsx"], imports: [] },
    },
  } as never) as { tag: string; children: string }[];

  const runBootstrapStatus = async (status: number) => {
    const win: Record<string, unknown> = { addEventListener: () => {} };
    runInNewContext(tags[0].children, {
      URLSearchParams,
      location: { pathname: "/ACME/chats/builder", origin: "https://board.example" },
      fetch: (url: string) => {
        if (url.includes("/chats/builder/bootstrap")) {
          return Promise.resolve({ ok: false, status, headers: { get: () => "" }, json: () => Promise.resolve({ error: "denied" }) });
        }
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => "" }, json: () => Promise.resolve(null), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
      },
      window: win,
      document: { createElement: () => ({}), head: { appendChild: () => {} }, addEventListener: () => {} },
    });
    const early = win[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] as { promise: Promise<unknown> } | undefined;
    return early?.promise;
  };

  await expect(runBootstrapStatus(401)).resolves.toEqual({ __earlyBootstrapHttpStatus: 401 });
  await expect(runBootstrapStatus(403)).resolves.toEqual({ __earlyBootstrapHttpStatus: 403 });
  await expect(runBootstrapStatus(500)).resolves.toBeNull();
});
