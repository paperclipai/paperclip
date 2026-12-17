// @vitest-environment jsdom
import { act, Profiler, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CompanySkills } from "./CompanySkills";
import { CompanySkills as ProductionCompanySkills } from "./CompanySkills.production";

const ERROR = "This file points outside the project, so Paperclip doesn't use it.";
const skill = {
  id: "skill-1", companyId: "company-1", key: "company/example", slug: "example", name: "Example", description: "Example skill",
  sourceType: "local_path", sourceLocator: "/project/skills/example", sourceLabel: "Project", sourceBadge: "local", sourcePath: null,
  editable: true, editableReason: null, trustLevel: "markdown_only", compatibility: "compatible", categories: [], tags: [], metadata: {},
  fileInventory: [{ path: "SKILL.md", kind: "skill" }, { path: "references/note.md", kind: "reference" }],
  usedByAgents: [], attachedAgentCount: 0, starCount: 0, forkCount: 0, installCount: 0, versionCount: 0, currentVersion: null, currentVersionId: null,
  sharingScope: "company", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};

vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "EX" }, companies: [] }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: () => {} }) }));
vi.mock("../hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: true }) }));
vi.mock("@/lib/router", async () => await import("react-router-dom"));
vi.mock("../components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));
vi.mock("../components/MarkdownEditor", () => ({ MarkdownEditor: () => null }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => { document.body.innerHTML = ""; });

it.each<[string, ComponentType]>([["current", CompanySkills], ["production", ProductionCompanySkills]])(
  "shows why a link is not used, and keeps the loaded file after any other error, on the %s page", async (_name, Page) => {
    let refused = false;
    let failing = false;
    let failures = 0;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.pathname.endsWith("/files")) {
        if (failing) {
          failures += 1;
          return reply({ error: "The file is not available." }, 500);
        }
        return url.searchParams.get("path") === "SKILL.md" && !refused
          ? reply({ skillId: skill.id, path: "SKILL.md", kind: "skill", content: "previous file", language: "markdown", markdown: true, editable: true })
          : reply({ error: ERROR, code: "skill_file_outside_project" }, 422);
      }
      if (url.pathname.endsWith("/skills/skill-1")) return reply(skill);
      if (url.pathname.endsWith("/folders")) return reply({ folders: [], unfiledCount: 0, allCount: 1 });
      return reply(url.pathname.endsWith("/skills") ? [skill] : []);
    });
    let go: (to: string) => void = () => {};
    const Navigate = () => { go = useNavigate(); return null; };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/skills/example/files/SKILL.md?tab=files"]}>
          <Navigate />
          <TooltipProvider>
            <Routes><Route path="/skills/*" element={<Page />} /></Routes>
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ));
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain("previous file"); }, { timeout: 5000 });
    await act(async () => go("/skills/example/files/references/note.md?tab=files"));
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain(ERROR); }, { timeout: 5000 });
    expect(host.textContent).not.toContain("previous file");
    await act(async () => go("/skills/example/files/SKILL.md?tab=files"));
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain("previous file"); }, { timeout: 5000 });
    failing = true;
    await act(async () => { await client.invalidateQueries(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(failures).toBeGreaterThan(0);
    expect(host.textContent).toContain("previous file");
    failing = false;
    refused = true;
    await act(async () => { await client.invalidateQueries(); });
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain(ERROR); }, { timeout: 5000 });
    expect(host.textContent).not.toContain("previous file");
    await act(async () => root.unmount());
  }, 60_000);

it("searches full descriptions via ?view=list&q on a realistic-size gallery, surfaces search errors with retry, and keeps render work bounded", async () => {
  const installedCount = 60;
  const catalogCount = 40;
  const targetIndex = 42;
  const tailNeedle = "tail-needle-42";
  const slimSkills = Array.from({ length: installedCount }, (_, index) => ({
    ...skill,
    id: `skill-${index}`,
    key: `company/skill-${index}`,
    slug: `skill-${index}`,
    name: `Skill ${String(index).padStart(2, "0")}`,
    description: `${"Short preview text ".repeat(14)}…`,
    fileInventory: [],
  }));
  const catalogSkills = Array.from({ length: catalogCount }, (_, index) => ({
    id: `catalog-${index}`,
    key: `catalog/skill-${index}`,
    slug: `catalog-skill-${index}`,
    name: `Catalog Skill ${index}`,
    description: `Catalog entry ${index}`,
    kind: "optional",
    category: "engineering",
    tags: ["engineering"],
    packageName: "@paperclipai/skills-catalog",
    packageVersion: "1.0.0",
    files: [],
  }));

  const requestedUrls: string[] = [];
  let failNextSearch = true;
  let searchAttempts = 0;
  let profilerCommits = 0;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://localhost");
    requestedUrls.push(`${url.pathname}${url.search}`);
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/skills/catalog")) return reply(catalogSkills);
    if (url.pathname.endsWith("/folders")) return reply({ folders: [], unfiledCount: installedCount, allCount: installedCount });
    if (url.pathname.endsWith("/skills")) {
      const q = url.searchParams.get("q");
      if (q) {
        searchAttempts += 1;
        if (failNextSearch) {
          failNextSearch = false;
          return reply({ error: "Search backend temporarily unavailable" }, 500);
        }
        return reply(q === tailNeedle ? [slimSkills[targetIndex]!] : []);
      }
      return reply(slimSkills);
    }
    return reply([]);
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/skills?tab=installed"]}>
          <TooltipProvider>
            <Profiler id="skills-gallery" onRender={() => { profilerCommits += 1; }}>
              <Routes>
                <Route path="/skills/*" element={<CompanySkills />} />
              </Routes>
            </Profiler>
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );

  await vi.waitFor(
    async () => {
      await act(async () => {});
      expect(host.textContent).toContain("Skill 00");
      expect(host.textContent).toContain(`Skill ${targetIndex}`);
    },
    { timeout: 5000 },
  );

  // Initial load must use ?view=list (never the full /skills payload)
  const initialSkillUrls = requestedUrls.filter((u) => u.includes("/companies/company-1/skills"));
  expect(initialSkillUrls).toEqual(["/api/companies/company-1/skills?view=list"]);

  const commitsBeforeSearch = profilerCommits;
  const searchInput = host.querySelector<HTMLInputElement>('[data-canonical-toolbar="skills"] input');
  expect(searchInput).not.toBeNull();

  // Type a search term that only exists past the 280-char preview on skill #42
  const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    nativeValueSetter?.call(searchInput, tailNeedle);
    searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // First search attempt fails -> error banner + Retry button must appear instead of silently hiding results
  await vi.waitFor(
    async () => {
      await act(async () => {});
      expect(searchAttempts).toBe(1);
      expect(host.textContent).toContain("Retry");
    },
    { timeout: 5000 },
  );

  // Click Retry -> server search succeeds and surfaces skill #42
  const retryButton = Array.from(host.querySelectorAll("button")).find((btn) => /retry/i.test(btn.textContent ?? ""));
  expect(retryButton).toBeDefined();
  await act(async () => {
    retryButton!.click();
  });

  await vi.waitFor(
    async () => {
      await act(async () => {});
      expect(searchAttempts).toBe(2);
      expect(host.textContent).toContain(`Skill ${targetIndex}`);
      expect(host.textContent).not.toContain("Skill 00");
    },
    { timeout: 5000 },
  );

  expect(requestedUrls).toContain(`/api/companies/company-1/skills?view=list&q=${tailNeedle}`);
  // Bounded render commits across search + error + retry on 100-item gallery
  expect(profilerCommits - commitsBeforeSearch).toBeLessThanOrEqual(20);

  await act(async () => root.unmount());
}, 60_000);
