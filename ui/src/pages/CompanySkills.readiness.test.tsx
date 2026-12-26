// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { CompanySkills } from "./CompanySkills";
import { isCompanySkillsPageContentReady, resolveCompanySkillsSurface } from "./company-skills-readiness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const mocks = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  pageContentReadyCalls: [] as Array<{ ready: boolean; enabled: boolean | undefined }>,
  connectivityStatus: "online" as "online" | "offline",
}));

const sampleSkill = {
  id: "skill-1",
  companyId: COMPANY_ID,
  key: "company/example",
  slug: "example",
  name: "Example Skill",
  description: "Example skill description",
  markdown: "---\nname: Example Skill\n---\n\n# Body\n\nRendered from detail.",
  sourceType: "managed",
  sourceLocator: null,
  sourceLabel: "Company",
  sourceBadge: "company",
  sourcePath: null,
  editable: true,
  editableReason: null,
  trustLevel: "markdown_only",
  compatibility: "compatible",
  categories: [],
  tags: [],
  metadata: {},
  fileInventory: [{ path: "SKILL.md", kind: "skill" }],
  usedByAgents: [],
  attachedAgentCount: 0,
  starCount: 0,
  forkCount: 0,
  installCount: 0,
  versionCount: 1,
  currentVersion: null,
  currentVersionId: "ver-1",
  sharingScope: "company",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: mocks.selectedCompanyId,
    selectedCompany: mocks.selectedCompanyId ? { id: mocks.selectedCompanyId, issuePrefix: "EX" } : null,
    companies: [],
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, _paintedAt?: number | null, options?: { enabled?: boolean }) => {
    mocks.pageContentReadyCalls.push({ ready, enabled: options?.enabled });
  },
}));

vi.mock("@/lib/connectivity", () => ({
  useConnectivity: () => ({ status: mocks.connectivityStatus }),
  useConnectivityStore: () => ({
    getSnapshot: () => ({ status: mocks.connectivityStatus }),
    probeNow: vi.fn(),
  }),
}));

vi.mock("@/lib/router", async () => await import("react-router-dom"));
vi.mock("../components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));
vi.mock("../components/MarkdownEditor", () => ({ MarkdownEditor: () => null }));

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("CompanySkills readiness and mount signal deduplication", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedCompanyId = COMPANY_ID;
    mocks.connectivityStatus = "online";
    mocks.pageContentReadyCalls.length = 0;
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("marks Installed tab ready as soon as /skills?view=list resolves while catalog and agents stay pending", async () => {
    let resolveList!: (response: Response) => void;
    let resolveCatalog!: (response: Response) => void;
    let resolveOther!: (response: Response) => void;
    const listPromise = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    const catalogPromise = new Promise<Response>((resolve) => {
      resolveCatalog = resolve;
    });
    const otherPromise = new Promise<Response>((resolve) => {
      resolveOther = resolve;
    });

    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills`) return listPromise;
      if (url.pathname === "/api/skills/catalog") return catalogPromise;
      return otherPromise;
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/skills?tab=installed"]}>
            <TooltipProvider>
              <Routes>
                <Route path="/skills/*" element={<CompanySkills />} />
              </Routes>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await flush();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveList(jsonResponse([sampleSkill]));
    });
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
    expect(container.textContent).toContain("Example Skill");

    await act(async () => {
      resolveCatalog(jsonResponse([]));
      resolveOther(jsonResponse([]));
    });
    await flush();
  });

  it("waits for catalogList on Discover tab and marks ready when both list and catalog settle", async () => {
    let resolveCatalog!: (response: Response) => void;
    let resolveOther!: (response: Response) => void;
    const catalogPromise = new Promise<Response>((resolve) => {
      resolveCatalog = resolve;
    });
    const otherPromise = new Promise<Response>((resolve) => {
      resolveOther = resolve;
    });

    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills`) return jsonResponse([sampleSkill]);
      if (url.pathname === "/api/skills/catalog") return catalogPromise;
      return otherPromise;
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/skills?tab=discover"]}>
            <TooltipProvider>
              <Routes>
                <Route path="/skills/*" element={<CompanySkills />} />
              </Routes>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await flush();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveCatalog(jsonResponse([]));
    });
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });

    await act(async () => {
      resolveOther(jsonResponse([]));
    });
    await flush();
  });

  it("does not abort or duplicate GET /skills/:ref under StrictMode and aborts in-flight detail on real unmount", async () => {
    const detailSignals: AbortSignal[] = [];
    let resolveDetail!: (response: Response) => void;
    let resolveOther!: (response: Response) => void;
    const detailPromise = new Promise<Response>((resolve) => {
      resolveDetail = resolve;
    });
    const otherPromise = new Promise<Response>((resolve) => {
      resolveOther = resolve;
    });

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills/example`) {
        if (init?.signal) detailSignals.push(init.signal);
        return detailPromise;
      }
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills/unmount-target`) {
        if (init?.signal) detailSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return otherPromise;
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/skills/example"]}>
              <TooltipProvider>
                <Routes>
                  <Route path="/skills/*" element={<CompanySkills />} />
                </Routes>
              </TooltipProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
    });

    await flush();
    expect(detailSignals).toHaveLength(1);
    expect(detailSignals[0]?.aborted).toBe(false);
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveDetail(jsonResponse(sampleSkill));
    });
    await flush();

    expect(detailSignals).toHaveLength(1);
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
    expect(container.textContent).toContain("Rendered from detail.");

    await act(async () => {
      root.unmount();
    });

    root = createRoot(container);
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/skills/unmount-target"]}>
            <TooltipProvider>
              <Routes>
                <Route path="/skills/*" element={<CompanySkills />} />
              </Routes>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(detailSignals).toHaveLength(2);
    expect(detailSignals[1]?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    await flush();
    expect(detailSignals[1]?.aborted).toBe(true);

    await act(async () => {
      resolveOther(jsonResponse([]));
    });
    await flush();
  });

  it("waits for catalogList, catalogDetail, and catalogFile on catalog detail surface", async () => {
    let resolveCatalogList!: (response: Response) => void;
    let resolveCatalogFile!: (response: Response) => void;
    let resolveOther!: (response: Response) => void;
    const catalogListPromise = new Promise<Response>((resolve) => {
      resolveCatalogList = resolve;
    });
    const catalogFilePromise = new Promise<Response>((resolve) => {
      resolveCatalogFile = resolve;
    });
    const otherPromise = new Promise<Response>((resolve) => {
      resolveOther = resolve;
    });

    const catalogEntry = {
      id: "cat-1",
      key: "catalog/example",
      slug: "catalog-example",
      name: "Catalog Example",
      description: "Catalog entry",
      kind: "optional",
      category: "engineering",
      tags: ["engineering"],
      requires: [],
      recommendedForRoles: [],
      compatibility: "compatible",
      trustLevel: "markdown_only",
      version: "1.0.0",
      contentHash: "abcdef1234567890abcdef1234567890",
      packageName: "@paperclipai/skills-catalog",
      packageVersion: "1.0.0",
      files: [{ path: "SKILL.md", kind: "skill" }],
    };

    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === "/api/skills/catalog") return catalogListPromise;
      if (url.pathname === "/api/skills/catalog/cat-1") return jsonResponse(catalogEntry);
      if (url.pathname === "/api/skills/catalog/cat-1/files") return catalogFilePromise;
      return otherPromise;
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/skills?catalog=cat-1"]}>
            <TooltipProvider>
              <Routes>
                <Route path="/skills/*" element={<CompanySkills />} />
              </Routes>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await flush();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveCatalogList(jsonResponse([catalogEntry]));
    });
    await flush();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveCatalogFile(jsonResponse({
        skillId: "cat-1",
        versionId: null,
        path: "SKILL.md",
        kind: "skill",
        content: "# Catalog body",
        language: "markdown",
        markdown: true,
        editable: false,
      }));
    });
    await flush();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });

    await act(async () => {
      resolveOther(jsonResponse([]));
    });
    await flush();
  });

  it("waits for /files?path=SKILL.md on disk-backed local_path skill detail without aborting file or versions under StrictMode", async () => {
    const fileSignals: AbortSignal[] = [];
    const versionSignals: AbortSignal[] = [];
    let resolveFile!: (response: Response) => void;
    let resolveVersions!: (response: Response) => void;
    let resolveOther!: (response: Response) => void;
    const filePromise = new Promise<Response>((resolve) => {
      resolveFile = resolve;
    });
    const versionsPromise = new Promise<Response>((resolve) => {
      resolveVersions = resolve;
    });
    const otherPromise = new Promise<Response>((resolve) => {
      resolveOther = resolve;
    });
    const localSkill = {
      ...sampleSkill,
      id: "skill-local",
      slug: "local-example",
      sourceType: "local_path",
      currentVersionId: null,
      markdown: "# Stale markdown",
    };

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills/local-example`) return jsonResponse(localSkill);
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills/skill-local`) return jsonResponse(localSkill);
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills/skill-local/files`) {
        if (init?.signal) fileSignals.push(init.signal);
        return filePromise;
      }
      if (url.pathname === `/api/companies/${COMPANY_ID}/skills/skill-local/versions`) {
        if (init?.signal) versionSignals.push(init.signal);
        return versionsPromise;
      }
      return otherPromise;
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.companySkills.detail(COMPANY_ID, "local-example"), localSkill);
    client.setQueryData(queryKeys.companySkills.detail(COMPANY_ID, "skill-local"), localSkill);
    act(() => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/skills/local-example?tab=versions"]}>
              <TooltipProvider>
                <Routes>
                  <Route path="/skills/*" element={<CompanySkills />} />
                </Routes>
              </TooltipProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
    });

    await flush();
    expect(fileSignals).toHaveLength(1);
    expect(fileSignals[0]?.aborted).toBe(false);
    expect(versionSignals).toHaveLength(1);
    expect(versionSignals[0]?.aborted).toBe(false);
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveFile(jsonResponse({
        skillId: "skill-local",
        versionId: null,
        path: "SKILL.md",
        kind: "skill",
        content: "# Live disk markdown",
        language: "markdown",
        markdown: true,
        editable: true,
      }));
      resolveVersions(jsonResponse([]));
    });
    await flush();
    expect(fileSignals).toHaveLength(1);
    expect(versionSignals).toHaveLength(1);
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });

    await act(async () => {
      resolveOther(jsonResponse([]));
    });
    await flush();
  });

  it("matches render precedence for mixed route and query params", () => {
    const mixedCatalogPending = resolveCompanySkillsSurface({
      isStudioNew: false,
      isDiscovery: false,
      activeView: "installed",
      selectedSkillId: null,
      selectedCatalogRef: "cat-1",
    });
    expect(mixedCatalogPending).toEqual({ kind: "catalog-detail", catalogRef: "cat-1" });
    expect(
      isCompanySkillsPageContentReady({
        surface: mixedCatalogPending,
        studioForkFromId: null,
        studioForkDetailViewKind: "loading",
        detailQueryEnabled: true,
        detailViewKind: "ready",
        fileQueryEnabled: false,
        hasActiveFile: false,
        fileViewKind: "loading",
        catalogDetailViewKind: "ready",
        catalogFileQueryEnabled: true,
        catalogFileViewKind: "ready",
        discoveryNeedsCatalog: false,
        skillsViewKind: "ready",
        catalogListViewKind: "loading",
      }),
    ).toBe(false);

    const viewCatalogWithoutRef = resolveCompanySkillsSurface({
      isStudioNew: false,
      isDiscovery: false,
      activeView: "catalog",
      selectedSkillId: "skill-1",
      selectedCatalogRef: null,
    });
    expect(viewCatalogWithoutRef).toEqual({ kind: "not-found" });
    expect(
      isCompanySkillsPageContentReady({
        surface: viewCatalogWithoutRef,
        studioForkFromId: null,
        studioForkDetailViewKind: "loading",
        detailQueryEnabled: true,
        detailViewKind: "ready",
        fileQueryEnabled: false,
        hasActiveFile: false,
        fileViewKind: "loading",
        catalogDetailViewKind: "loading",
        catalogFileQueryEnabled: false,
        catalogFileViewKind: "loading",
        discoveryNeedsCatalog: false,
        skillsViewKind: "loading",
        catalogListViewKind: "ready",
      }),
    ).toBe(false);

    const reviewSurface = resolveCompanySkillsSurface({
      isStudioNew: false,
      isDiscovery: true,
      isReview: true,
      activeView: "installed",
      selectedSkillId: null,
      selectedCatalogRef: null,
    });
    expect(reviewSurface).toEqual({ kind: "review" });
    expect(
      isCompanySkillsPageContentReady({
        surface: reviewSurface,
        studioForkFromId: null,
        studioForkDetailViewKind: "loading",
        detailQueryEnabled: false,
        detailViewKind: "loading",
        fileQueryEnabled: false,
        hasActiveFile: false,
        fileViewKind: "loading",
        catalogDetailViewKind: "loading",
        catalogFileQueryEnabled: false,
        catalogFileViewKind: "loading",
        discoveryNeedsCatalog: false,
        skillsViewKind: "ready",
        catalogListViewKind: "loading",
        mcpSkillsViewKind: "loading",
      }),
    ).toBe(false);
    expect(
      isCompanySkillsPageContentReady({
        surface: reviewSurface,
        studioForkFromId: null,
        studioForkDetailViewKind: "loading",
        detailQueryEnabled: false,
        detailViewKind: "loading",
        fileQueryEnabled: false,
        hasActiveFile: false,
        fileViewKind: "loading",
        catalogDetailViewKind: "loading",
        catalogFileQueryEnabled: false,
        catalogFileViewKind: "loading",
        discoveryNeedsCatalog: false,
        skillsViewKind: "loading",
        catalogListViewKind: "loading",
        mcpSkillsViewKind: "ready",
      }),
    ).toBe(true);
    expect(
      isCompanySkillsPageContentReady({
        surface: reviewSurface,
        studioForkFromId: null,
        studioForkDetailViewKind: "loading",
        detailQueryEnabled: false,
        detailViewKind: "loading",
        fileQueryEnabled: false,
        hasActiveFile: false,
        fileViewKind: "loading",
        catalogDetailViewKind: "loading",
        catalogFileQueryEnabled: false,
        catalogFileViewKind: "loading",
        discoveryNeedsCatalog: false,
        skillsViewKind: "loading",
        catalogListViewKind: "loading",
        mcpSkillsViewKind: "error",
      }),
    ).toBe(true);
  });

  it("waits for /mcp-skills on ?tab=review even when installed skills are cached, and skips fetching the catalog", async () => {
    let resolveMcpSkills!: (response: Response) => void;
    const mcpSkillsPromise = new Promise<Response>((resolve) => {
      resolveMcpSkills = resolve;
    });
    let catalogRequestCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl, "http://localhost");
        if (url.pathname.endsWith("/mcp-skills")) return mcpSkillsPromise;
        if (url.pathname.includes("/skills/catalog")) {
          catalogRequestCount += 1;
          return Promise.resolve(jsonResponse([]));
        }
        if (url.pathname.endsWith("/folders")) return Promise.resolve(jsonResponse({ folders: [], unfiledCount: 1, allCount: 1 }));
        if (url.pathname.endsWith("/skills")) return Promise.resolve(jsonResponse([sampleSkill]));
        return Promise.resolve(jsonResponse([]));
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Pre-populate installed skills cache to verify Review does not report ready early.
    queryClient.setQueryData([...queryKeys.companySkills.list(COMPANY_ID), "list"], [sampleSkill]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/skills?tab=review"]}>
            <TooltipProvider>
              <Routes>
                <Route path="/skills/*" element={<CompanySkills />} />
              </Routes>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await flush();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });
    expect(catalogRequestCount).toBe(0);

    await act(async () => {
      resolveMcpSkills(jsonResponse({ skills: [] }));
    });
    await flush();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
    expect(catalogRequestCount).toBe(0);

    // Positive control: navigating to Discover triggers the catalog request and increments the counter.
    const discoverLink = [...container.querySelectorAll("a, button")].find(
      (element) => element.textContent?.trim() === "Discover",
    ) as HTMLElement | undefined;
    expect(discoverLink).toBeDefined();
    await act(async () => {
      discoverLink!.click();
    });
    await flush();

    expect(catalogRequestCount).toBeGreaterThan(0);
  });
});
