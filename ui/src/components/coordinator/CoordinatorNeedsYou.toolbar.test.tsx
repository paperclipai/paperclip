// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({
  resolverRendered: vi.fn(),
  byView: {} as Record<string, AttentionItem[]>,
  listCalls: [] as Array<{ view?: string }>,
  agents: [] as Agent[] | null,
  agentsGate: null as null | Promise<void>,
  users: [{ principalId: "dotta", status: "active", user: { name: "Dotta" } }] as Array<{ principalId: string; status: string; user: { name: string } }>,
  boardAccess: null as null | Record<string, unknown>,
  boardAccessGate: null as null | Promise<void>,
  navigate: vi.fn(), breadcrumbs: vi.fn(), openPanel: vi.fn(), closePanel: vi.fn(), setPanelVisible: vi.fn(),
}));
vi.mock("@/api/inboxDismissals", () => ({ inboxDismissalsApi: { restore: vi.fn(async () => ({})), dismiss: vi.fn(async () => ({})) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ openPanel: fixture.openPanel, closePanel: fixture.closePanel, setPanelVisible: fixture.setPanelVisible, panelVisible: true }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }) }));
vi.mock("@/lib/router", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/router")>(), useNavigate: () => fixture.navigate }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => {
  if (fixture.agentsGate) await fixture.agentsGate;
  if (!fixture.agents) throw new Error("Agents unavailable");
  return fixture.agents;
} } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({ accessApi: {
  listUserDirectory: async () => ({ users: fixture.users }),
  getCurrentBoardAccess: async () => {
    if (fixture.boardAccessGate) await fixture.boardAccessGate;
    if (!fixture.boardAccess) throw new Error("No board access");
    return fixture.boardAccess;
  },
} }));
vi.mock("@/api/attention", () => ({ attentionApi: {
  claim: vi.fn(async () => ({})),
  close: vi.fn(async () => ({ until: null })),
  list: async (_companyId: string, options: { view?: string }) => {
    fixture.listCalls.push(options);
    return { items: [...(fixture.byView[options.view ?? ""] ?? [])], viewCounts: { mine: 0, unassigned: 0, company: 0, archived: 0, all: 0 }, receipts: [] };
  },
  history: async () => ({ items: [], nextCursor: null }),
  runHistory: async () => ({ items: [], nextCursor: null }),
} }));
vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: { div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => <div id={id} tabIndex={tabIndex}>{children}</div> },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));
vi.mock("@/components/AttentionInteractionResolver", () => ({ AttentionInteractionResolver: ({ interactionId }: { interactionId: string }) => {
  fixture.resolverRendered(interactionId);
  return <span>{interactionId}</span>;
} }));

function Location() { return <output data-location>{useLocation().search}</output>; }

const member = (membershipRole: string) => ({ userId: "reviewer", source: "session", isInstanceAdmin: false, companyIds: ["company"],
  memberships: [{ companyId: "company", membershipRole, status: "active" }] });
const card = (id: string, minutesAgo: number, extra: { userId?: string; agentId?: string; project?: { id: string; name: string } } = {}) => ({
  id, sourceKind: "issue_thread_interaction", inlineResolvable: true,
  subject: { id, kind: "interaction", title: `Card ${id}`, metadata: { issueId: `task-${id}`, ...(extra.agentId ? { createdByAgentId: extra.agentId } : {}) } },
  relatedIssue: { id: `task-${id}`, identifier: `PAP-${id}`, title: `Task ${id}`, href: `/PAP/issues/PAP-${id}` },
  project: extra.project ?? null, originAgentName: null, activityAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  audience: { kind: "user", userId: extra.userId ?? "reviewer", reason: "addressee" },
}) as unknown as AttentionItem;
const website = { id: "project-web", name: "Website" };

let root: Root;
let container: HTMLDivElement;
let client: QueryClient | null = null;
beforeEach(() => {
  fixture.byView = {}; fixture.listCalls = []; fixture.boardAccess = null; fixture.boardAccessGate = null; fixture.agentsGate = null;
  fixture.agents = [{ id: "agent-cos", name: "Chief of Staff" }] as Agent[];
  fixture.users = [{ principalId: "dotta", status: "active", user: { name: "Dotta" } }];
  localStorage.clear();
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); client?.clear(); client = null; container.remove(); vi.restoreAllMocks(); });
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function visit(url: string, threeColumn = false) {
  if (client) {
    await act(async () => root.unmount());
    client.clear();
    root = createRoot(container);
  }
  fixture.listCalls = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client!}><MemoryRouter initialEntries={[url]}><CoordinatorNeedsYou threeColumn={threeColumn} /><Location /></MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}
const filterTrigger = () => container.querySelector<HTMLButtonElement>("button[data-decisions-filter-trigger]")!;
async function openFilters() {
  const trigger = filterTrigger();
  if (trigger.getAttribute("aria-expanded") !== "true") {
    await act(async () => { trigger.click(); });
    await flush();
  }
  return document.querySelector<HTMLElement>('[aria-label="Filters"]')!;
}
async function closeFilters() {
  const trigger = filterTrigger();
  if (trigger.getAttribute("aria-expanded") === "true") {
    await act(async () => { trigger.click(); });
    await flush();
  }
}
function optionLabels(section: "assignee" | "agents" | "projects") {
  const group = document.querySelector<HTMLElement>(`[data-filter-options="${section}"]`);
  return group ? [...group.querySelectorAll<HTMLLabelElement>("label")] : [];
}
function selectedOptionText(section: "assignee" | "agents" | "projects") {
  const selected = optionLabels(section).find((label) =>
    label.querySelector('[role="checkbox"]')?.getAttribute("aria-checked") === "true",
  );
  return selected?.textContent?.trim() ?? null;
}
function activeGroupByText() {
  const active = document.querySelector<HTMLButtonElement>('[data-filter-options="group-by"] button[aria-pressed="true"]');
  return active?.textContent?.trim() ?? null;
}
async function chooseSectionOption(section: "assignee" | "agents" | "projects", optionLabel: string) {
  await openFilters();
  const label = optionLabels(section).find((node) => node.textContent?.trim() === optionLabel);
  expect(label, `${section} -> ${optionLabel}`).toBeDefined();
  const checkbox = label!.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
  await act(async () => { checkbox.click(); });
  await flush();
}
async function chooseGroupBy(optionLabel: string) {
  await openFilters();
  const button = [...document.querySelectorAll<HTMLButtonElement>('[data-filter-options="group-by"] button')]
    .find((node) => node.textContent?.trim() === optionLabel);
  expect(button, `group-by -> ${optionLabel}`).toBeDefined();
  await act(async () => { button!.click(); });
  await flush();
}
const cards = () => [...container.querySelectorAll("[data-attention-card]")].map((node) => node.getAttribute("data-attention-card"));
const location = () => container.querySelector("[data-location]")?.textContent;
const listedViews = () => fixture.listCalls.map((call) => call.view);

describe("Needs You keeps its toolbar between visits", () => {
  it("bounds resolver work when paging through 320 requests and changing rows", async () => {
    fixture.byView = { mine: Array.from({ length: 320 }, (_, i) => card(String(i), i)) };
    let renders = 0;
    fixture.resolverRendered.mockImplementation(() => {
      if (++renders > 32) throw new Error("Inactive decision rows mounted resolvers");
    });
    try {
      await visit("/decisions", true);
      const rows = () => container.querySelectorAll<HTMLButtonElement>("[data-decision-row]");
      await vi.waitFor(() => expect(rows()).toHaveLength(40));
      for (let page = 2; page <= 8; page++) {
        const more = Array.from(container.querySelectorAll("button")).find(el => el.textContent === "Show more decisions");
        await act(async () => more!.click());
        expect(rows()).toHaveLength(40 * page);
      }
      await act(async () => rows()[319].click());
      expect(cards()).toEqual([rows()[319].dataset.decisionRow]);
      expect(renders).toBeGreaterThan(0);
      expect(renders).toBeLessThanOrEqual(32);
    } finally {
      fixture.resolverRendered.mockReset();
    }
  });

  it("lists the authorized feed and opens only the selected card in the experimental inbox", async () => {
    fixture.byView = { mine: [card("one", 1), card("two", 2)] };
    await visit("/decisions", true);
    const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>("[data-decision-row]"));
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(cards()).toEqual([rows()[0].dataset.decisionRow]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" })); });
    expect(cards()).toEqual([rows()[1].dataset.decisionRow]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k" })); });
    expect(cards()).toEqual([rows()[0].dataset.decisionRow]);
    await act(async () => rows()[1].click());
    expect(cards()).toEqual([rows()[1].dataset.decisionRow]);
    expect(rows()[1].getAttribute("aria-current")).toBe("true");
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    expect(rows()).toHaveLength(0);
  });

  it("opens Assigned to you for a board member with no kept choice, and keeps the chosen assignee, agent, project and grouping on the next visit", async () => {
    fixture.boardAccess = member("admin");
    const ours = card("ours", 1, { agentId: "agent-cos", project: website });
    fixture.byView = { all: [ours, card("dottas", 2, { userId: "dotta", agentId: "agent-cos", project: website })], mine: [ours] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    expect(filterTrigger().getAttribute("aria-label")).toBe("Filter decisions");
    expect(filterTrigger().querySelector("[data-decisions-filter-count]")).toBeNull();
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(selectedOptionText("agents")).toBe("All agents");
    expect(selectedOptionText("projects")).toBe("All projects");
    expect(activeGroupByText()).toBe("By type");
    expect(location()).toBe("");
    expect(listedViews()).toEqual(["mine"]);

    await chooseSectionOption("assignee", "All assignees");
    expect(location()).toBe("?view=all");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "dottas"]));
    await chooseSectionOption("agents", "Chief of Staff");
    await chooseSectionOption("projects", "Website");
    await chooseGroupBy("By project");
    expect(filterTrigger().querySelector("[data-decisions-filter-count]")?.textContent).toBe("4");
    await closeFilters();

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "dottas"]));
    expect(filterTrigger().querySelector("[data-decisions-filter-count]")?.textContent).toBe("4");
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("All assignees");
    expect(selectedOptionText("agents")).toBe("Chief of Staff");
    expect(selectedOptionText("projects")).toBe("Website");
    expect(activeGroupByText()).toBe("By project");
    expect([...container.querySelectorAll("h2")].map((heading) => heading.textContent)).toContain("Website");
    expect(location()).toBe("");
    expect(listedViews()).toEqual(["all"]);

    await chooseSectionOption("assignee", "Assigned to you");
    expect(location()).toBe("?view=mine");
    await closeFilters();
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(listedViews()).toEqual(["mine"]);
  });

  it("shows the decision recipient next to the timestamp, separately from who asked", async () => {
    fixture.boardAccess = member("admin");
    const own = { ...card("ours", 1, { agentId: "agent-cos" }), originAgentName: "Paperclip QA" };
    const audienceCard = (id: string, audience: AttentionItem["audience"]) => ({
      ...own, id, subject: { ...own.subject, id: `${id}-subject` }, audience,
    });
    fixture.byView = { mine: [own], all: [
      own,
      audienceCard("theirs", { kind: "user", userId: "dotta", reason: "addressee" }),
      audienceCard("pool", { kind: "pool", userId: null, reason: "none" }),
      { ...audienceCard("company", { kind: "company", userId: null, reason: "none" }), sourceKind: "failed_run" },
    ] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    expect(container.querySelector('[aria-label="Inbox views"] [aria-current="page"]')?.textContent).toBe("Needs attention");
    await chooseSectionOption("assignee", "All assignees");
    const row = (id: string) => container.querySelector(`[data-attention-card="${id}"]`)!;
    const label = (id: string) => row(id).querySelector("[data-attention-audience]");
    await vi.waitFor(() => expect(cards()).toHaveLength(4));
    expect(label("ours")?.textContent).toBe("For you");
    expect(label("ours")?.getAttribute("title")).toMatch(/Why me/);
    expect(label("theirs")?.textContent).toBe("For Dotta");
    expect(label("pool")?.textContent).toContain("No owner yet");
    expect(label("company")).toBeNull();
    expect(row("theirs").querySelector("[data-attention-type-label]")?.textContent).not.toContain("Dotta");
    const requester = row("theirs").querySelector("[data-attention-requester]");
    expect(requester?.textContent).toContain("from Paperclip QA");
    expect(requester?.closest("[data-attention-context]")).toBeNull();
    const recipientContext = label("theirs")?.closest("[data-attention-context]");
    expect(recipientContext?.querySelector("time")).toBeTruthy();
  });

  it("reopens one person's cards, and a link's own view wins without replacing the kept choice", async () => {
    fixture.boardAccess = member("admin");
    fixture.byView = { all: [card("ours", 1), card("dottas", 2, { userId: "dotta" })], company: [card("alert", 3, { userId: "dotta" })] };
    await visit("/decisions");
    await openFilters();
    await vi.waitFor(() => expect(selectedOptionText("assignee")).toBe("Assigned to you"));
    await chooseSectionOption("assignee", "Dotta");
    expect(location()).toBe("?view=all&for=dotta");
    expect(cards()).toEqual(["dottas"]);
    await closeFilters();

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["dottas"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Dotta");
    await closeFilters();

    await visit("/decisions?view=company");
    await vi.waitFor(() => expect(cards()).toEqual(["alert"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Company alerts");
    await closeFilters();

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["dottas"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Dotta");
  });

  it("opens Assigned to you for a viewer, even when another person's cards were kept on this browser", async () => {
    fixture.boardAccess = member("admin");
    fixture.byView = { all: [card("ours", 1), card("dottas", 2, { userId: "dotta" })], mine: [card("ours", 1)] };
    await visit("/decisions");
    await chooseSectionOption("assignee", "Dotta");
    await closeFilters();

    fixture.boardAccess = member("viewer");
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(optionLabels("assignee").map((option) => option.textContent?.trim())).toEqual(["Assigned to you", "No owner yet", "Company alerts"]);
    expect(listedViews()).toEqual(["mine"]);
  });

  it("opens Assigned to you when board access cannot be read", async () => {
    fixture.byView = { all: [card("ours", 1), card("dottas", 2, { userId: "dotta" })], mine: [card("ours", 1)] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(optionLabels("assignee").every((label) => !label.querySelector<HTMLButtonElement>('[role="checkbox"]')?.disabled)).toBe(true);
    expect(listedViews()).toEqual(["mine"]);
  });

  it("loads Assigned to you without waiting for board access when nothing is kept", async () => {
    let release!: () => void;
    fixture.boardAccessGate = new Promise<void>((resolve) => { release = resolve; });
    fixture.boardAccess = member("admin");
    fixture.byView = { all: [card("ours", 1), card("dottas", 2, { userId: "dotta" })], mine: [card("ours", 1)] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(optionLabels("assignee").every((label) => !label.querySelector<HTMLButtonElement>('[role="checkbox"]')?.disabled)).toBe(true);

    await act(async () => release()); await flush(); await flush();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(cards()).toEqual(["ours"]);
    expect(listedViews()).toEqual(["mine"]);
  });

  it("reads no feed until board access is known when All assignees is kept, so Assigned to you never shows first", async () => {
    fixture.boardAccess = member("admin");
    fixture.byView = { all: [card("ours", 1), card("dottas", 2, { userId: "dotta" })], mine: [card("ours", 1)] };
    await visit("/decisions");
    await chooseSectionOption("assignee", "All assignees");
    await closeFilters();

    let release!: () => void;
    fixture.boardAccessGate = new Promise<void>((resolve) => { release = resolve; });
    await visit("/decisions");
    expect(listedViews()).toEqual([]);
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading decisions");
    expect(cards()).toEqual([]);
    expect(container.querySelector("[data-needs-you-summary]")).toBeNull();
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("All assignees");
    expect(optionLabels("assignee").every((label) => label.querySelector<HTMLButtonElement>('[role="checkbox"]')?.disabled)).toBe(true);

    await act(async () => release()); await flush(); await flush();
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "dottas"]));
    expect(selectedOptionText("assignee")).toBe("All assignees");
    expect(optionLabels("assignee").every((label) => !label.querySelector<HTMLButtonElement>('[role="checkbox"]')?.disabled)).toBe(true);
    expect(listedViews()).toEqual(["all"]);
  });

  it("still names a kept project with no open cards, so the filter never reads as All projects", async () => {
    fixture.boardAccess = member("admin");
    fixture.byView = { mine: [card("ours", 1, { project: website }), card("other", 2)] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "other"]));
    await chooseSectionOption("projects", "Website");
    expect(cards()).toEqual(["ours"]);
    await closeFilters();

    fixture.byView = { mine: [card("other", 2)] };
    await visit("/decisions");
    await vi.waitFor(() => expect(container.textContent).toContain("No open decisions match these filters."));
    await openFilters();
    expect(selectedOptionText("projects")).toBe("Website");
    await chooseSectionOption("projects", "All projects");
    expect(cards()).toEqual(["other"]);
  });

  it("stops filtering by a kept agent the company no longer has", async () => {
    fixture.agents = [{ id: "agent-cos", name: "Chief of Staff" }, { id: "agent-old", name: "Old agent" }] as Agent[];
    fixture.boardAccess = member("admin");
    fixture.byView = { mine: [card("ours", 1, { agentId: "agent-old" }), card("other", 2)] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "other"]));
    await chooseSectionOption("agents", "Old agent");
    expect(cards()).toEqual(["ours"]);
    await closeFilters();

    fixture.agents = [{ id: "agent-cos", name: "Chief of Staff" }] as Agent[];
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "other"]));
    await openFilters();
    expect(selectedOptionText("agents")).toBe("All agents");
  });

  it("shows every agent's cards while the agent list cannot be read, then filters by the kept agent again", async () => {
    fixture.boardAccess = member("admin");
    fixture.byView = { mine: [card("ours", 1, { agentId: "agent-cos" }), card("other", 2)] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "other"]));
    await chooseSectionOption("agents", "Chief of Staff");
    expect(cards()).toEqual(["ours"]);
    await closeFilters();

    fixture.agents = null;
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "other"]));
    await openFilters();
    expect(selectedOptionText("agents")).toBe("All agents");
    await closeFilters();

    fixture.agents = [{ id: "agent-cos", name: "Chief of Staff" }] as Agent[];
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    await openFilters();
    expect(selectedOptionText("agents")).toBe("Chief of Staff");
  });

  it("lets a decision link clear kept filters for that visit only", async () => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: vi.fn() });
    fixture.boardAccess = member("admin");
    const linked = { ...card("linked", 3), sourceKind: "decision", subject: { id: "target", kind: "decision", title: "Linked decision" } } as unknown as AttentionItem;
    fixture.byView = { mine: [card("ours", 1, { agentId: "agent-cos", project: website }), linked] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "linked"]));
    await chooseSectionOption("agents", "Chief of Staff");
    await chooseSectionOption("projects", "Website");
    expect(cards()).toEqual(["ours"]);
    await closeFilters();

    await visit("/decisions?decisionId=target");
    for (let tick = 0; tick < 5; tick++) await flush();
    expect(container.querySelector("#coordinator-decision-target")).not.toBeNull();
    await openFilters();
    expect(selectedOptionText("agents")).toBe("All agents");
    expect(selectedOptionText("projects")).toBe("All projects");
    expect(location()).not.toContain("decisionId");
    await chooseGroupBy("By task");
    await closeFilters();

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
    await openFilters();
    expect(selectedOptionText("agents")).toBe("Chief of Staff");
    expect(selectedOptionText("projects")).toBe("Website");
    expect(activeGroupByText()).toBe("By task");
  });

  it("keeps a decision link's card in view when the agent list loads after it", async () => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: vi.fn() });
    fixture.boardAccess = member("admin");
    const linked = { ...card("linked", 3), sourceKind: "decision", subject: { id: "target", kind: "decision", title: "Linked decision" } } as unknown as AttentionItem;
    fixture.byView = { mine: [card("ours", 1, { agentId: "agent-cos" }), linked] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours", "linked"]));
    await chooseSectionOption("agents", "Chief of Staff");
    expect(cards()).toEqual(["ours"]);
    await closeFilters();

    let release!: () => void;
    fixture.agentsGate = new Promise<void>((resolve) => { release = resolve; });
    await visit("/decisions?decisionId=target");
    for (let tick = 0; tick < 5; tick++) await flush();
    expect(location()).not.toContain("decisionId");
    await act(async () => release()); await flush(); await flush();
    expect(cards()).toEqual(["ours", "linked"]);
    await openFilters();
    expect(selectedOptionText("agents")).toBe("All agents");
  });

  it("returns from Archived to the kept assignee", async () => {
    fixture.boardAccess = member("admin");
    fixture.byView = { all: [card("ours", 1), card("dottas", 2, { userId: "dotta" })], unassigned: [card("pool", 4)], archived: [] };
    await visit("/decisions");
    await chooseSectionOption("assignee", "No owner yet");
    await vi.waitFor(() => expect(cards()).toEqual(["pool"]));
    await closeFilters();

    await visit("/decisions?view=archived");
    await vi.waitFor(() => expect(container.querySelector("h1")?.textContent).toBe("Archived"));
    await act(async () => container.querySelector<HTMLElement>('[aria-label="Back to Needs You"]')!.click()); await flush();
    expect(location()).toBe("");
    await vi.waitFor(() => expect(cards()).toEqual(["pool"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("No owner yet");
  });

  it("keeps saved filters when switching to Waiting and back to Needs attention, and loads Waiting without waiting for board access", async () => {
    fixture.boardAccess = member("admin");
    const dottas = card("dottas", 1, { userId: "dotta", agentId: "agent-cos", project: website });
    const other = card("other", 2);
    const waiting = card("waiting-1", 3);
    fixture.byView = { all: [dottas, other], waiting: [waiting] };
    await visit("/decisions");
    await chooseSectionOption("assignee", "Dotta");
    await vi.waitFor(() => expect(cards()).toEqual(["dottas"]));
    const folderDescription = () => container.querySelector("[data-inbox-folders] p")?.textContent ?? null;
    expect(folderDescription()).toBeNull();
    await chooseSectionOption("agents", "Chief of Staff");
    await chooseSectionOption("projects", "Website");
    await closeFilters();

    const waitingTab = [...container.querySelectorAll<HTMLAnchorElement>('[aria-label="Inbox views"] a')].find((link) => link.textContent?.startsWith("Waiting"))!;
    expect(waitingTab.getAttribute("href")).toBe("/decisions?folder=waiting");
    await act(async () => waitingTab.click()); await flush();
    await vi.waitFor(() => expect(cards()).toEqual(["waiting-1"]));
    expect(folderDescription()).toBeNull();

    const needsTab = [...container.querySelectorAll<HTMLAnchorElement>('[aria-label="Inbox views"] a')].find((link) => link.textContent === "Needs attention")!;
    expect(needsTab.getAttribute("href")).toBe("/decisions");
    await act(async () => needsTab.click()); await flush();
    await vi.waitFor(() => expect(cards()).toEqual(["dottas"]));
    await openFilters();
    expect(selectedOptionText("assignee")).toBe("Dotta");
    expect(selectedOptionText("agents")).toBe("Chief of Staff");
    expect(selectedOptionText("projects")).toBe("Website");
    await closeFilters();

    // Visiting ?folder=waiting directly loads waiting feed immediately even while boardAccess is pending,
    // without applying Needs You's saved person/agent/project filters, and keeps a Waiting filter chosen
    // before boardAccess settles.
    let releaseBoardAccess!: () => void;
    fixture.boardAccessGate = new Promise<void>((resolve) => { releaseBoardAccess = resolve; });
    const waitingAgent = card("waiting-agent", 2, { agentId: "agent-cos" });
    fixture.byView = { ...fixture.byView, waiting: [waitingAgent, waiting] };
    await visit("/decisions?folder=waiting");
    await vi.waitFor(() => expect(cards()).toEqual(["waiting-agent", "waiting-1"]));
    expect(listedViews()).toEqual(["waiting"]);

    await chooseSectionOption("agents", "Chief of Staff");
    expect(cards()).toEqual(["waiting-agent"]);

    await act(async () => releaseBoardAccess()); await flush(); await flush();
    expect(selectedOptionText("agents")).toBe("Chief of Staff");
    expect(cards()).toEqual(["waiting-agent"]);
  });

  it("clears all active filters and grouping from the popover Clear button", async () => {
    fixture.boardAccess = member("admin");
    const ours = card("ours", 1, { agentId: "agent-cos", project: website });
    const dottas = card("dottas", 2, { userId: "dotta", agentId: "agent-cos", project: website });
    fixture.byView = { all: [ours, dottas], mine: [ours] };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));

    await chooseSectionOption("assignee", "All assignees");
    await chooseSectionOption("agents", "Chief of Staff");
    await chooseSectionOption("projects", "Website");
    await chooseGroupBy("By agent");
    expect(filterTrigger().querySelector("[data-decisions-filter-count]")?.textContent).toBe("4");

    const clearButton = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Filters"] button')]
      .find((button) => button.textContent?.trim() === "Clear")!;
    expect(clearButton).toBeDefined();
    await act(async () => { clearButton.click(); });
    await flush();

    expect(filterTrigger().querySelector("[data-decisions-filter-count]")).toBeNull();
    expect(selectedOptionText("assignee")).toBe("Assigned to you");
    expect(selectedOptionText("agents")).toBe("All agents");
    expect(selectedOptionText("projects")).toBe("All projects");
    expect(activeGroupByText()).toBe("By type");
    await vi.waitFor(() => expect(cards()).toEqual(["ours"]));
  });

  it("resets popover searches on close so shrinking option lists never leave hidden filters active", async () => {
    fixture.boardAccess = member("admin");
    const needsCards = Array.from({ length: 8 }, (_, index) =>
      card(`needs-${index}`, index + 1, { project: { id: `proj-${index}`, name: `Project ${index}` } }),
    );
    const waitingCards = [
      card("wait-1", 1, { project: { id: "proj-wait-1", name: "Waiting Alpha" } }),
      card("wait-2", 2, { project: { id: "proj-wait-2", name: "Waiting Beta" } }),
    ];
    fixture.byView = { mine: needsCards, waiting: waitingCards };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toHaveLength(8));

    await openFilters();
    const projectSearch = document.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')!;
    expect(projectSearch).not.toBeNull();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeInputValueSetter.call(projectSearch, "Project 7");
      projectSearch.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(optionLabels("projects").map((label) => label.textContent?.trim())).toEqual(["Project 7"]);

    await closeFilters();
    const waitingTab = [...container.querySelectorAll<HTMLAnchorElement>('[aria-label="Inbox views"] a')]
      .find((link) => link.textContent?.startsWith("Waiting"))!;
    await act(async () => { waitingTab.click(); });
    await flush();
    await vi.waitFor(() => expect(cards()).toEqual(["wait-1", "wait-2"]));

    await openFilters();
    expect(document.querySelector('input[aria-label="Search projects"]')).toBeNull();
    expect(optionLabels("projects").map((label) => label.textContent?.trim())).toEqual([
      "All projects",
      "Waiting Alpha",
      "Waiting Beta",
    ]);
  });

  it("handles company-sized assignee, agent, and project lists with linear search work", async () => {
    const COUNT = 250;
    fixture.boardAccess = member("admin");
    fixture.agents = Array.from({ length: COUNT }, (_, index) => ({
      id: `agent-${index}`,
      name: `Agent ${String(index).padStart(3, "0")}`,
    })) as Agent[];
    fixture.users = Array.from({ length: COUNT }, (_, index) => ({
      principalId: `user-${index}`,
      status: "active",
      user: { name: `Person ${String(index).padStart(3, "0")}` },
    }));
    const largeCards = Array.from({ length: COUNT }, (_, index) =>
      card(`card-${index}`, index + 1, {
        agentId: `agent-${index}`,
        project: { id: `proj-${index}`, name: `Project ${String(index).padStart(3, "0")}` },
      }),
    );
    fixture.byView = { mine: largeCards, all: largeCards };
    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toHaveLength(40));

    await openFilters();
    expect(optionLabels("assignee").length).toBeGreaterThan(COUNT);
    expect(optionLabels("agents")).toHaveLength(COUNT + 1);
    expect(optionLabels("projects")).toHaveLength(COUNT + 1);

    // Measure normalization work across keystrokes in all three searches:
    // pre-indexed search keys must keep toLocaleLowerCase calls bounded O(1) per keystroke, not O(N).
    const originalLower = String.prototype.toLocaleLowerCase;
    let lowerCalls = 0;
    const MAX_LOWER_CALLS = 100;
    vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
      lowerCalls += 1;
      if (lowerCalls > MAX_LOWER_CALLS) {
        throw new Error(`Exceeded deterministic toLocaleLowerCase budget (${MAX_LOWER_CALLS})`);
      }
      return originalLower.call(this, locales);
    });

    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const typeSearch = async (ariaLabel: string, text: string) => {
      const input = document.querySelector<HTMLInputElement>(`input[aria-label="${ariaLabel}"]`)!;
      expect(input, ariaLabel).not.toBeNull();
      await act(async () => {
        nativeInputValueSetter.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await flush();
    };

    await typeSearch("Search assignees", "Person 241");
    expect(optionLabels("assignee").map((label) => label.textContent?.trim())).toEqual(["Person 241"]);

    await typeSearch("Search agents", "Agent 199");
    expect(optionLabels("agents").map((label) => label.textContent?.trim())).toEqual(["Agent 199"]);

    await typeSearch("Search projects", "Project 123");
    expect(optionLabels("projects").map((label) => label.textContent?.trim())).toEqual(["Project 123"]);

    expect(lowerCalls).toBeLessThanOrEqual(MAX_LOWER_CALLS);
  });

  it("uses no grouping by default, unified folder dropdown, foldable group headers, and no View menu in experimental three-column mode", async () => {
    window.localStorage.removeItem("paperclip:decision-inbox:group-by:v1");
    window.localStorage.removeItem("paperclip:decision-inbox:list-width:v1");
    const first = { ...card("one", 1, { agentId: "agent-cos" }), originAgentName: "Chief of Staff" };
    const second = { ...card("two", 2, { agentId: "agent-qa" }), originAgentName: "QA Runner" };
    const staleCard = { ...card("stale-1", 3), stale: { reason: "aged" as const } };
    fixture.byView = { mine: [first, second, staleCard], archived: [first] };

    await visit("/decisions", true);
    const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>("[data-decision-row]"));
    await vi.waitFor(() => expect(rows()).toHaveLength(2));

    // Default grouping is "none" with no group headers and no false active filter badge.
    expect(container.querySelectorAll("[data-decision-group-header]")).toHaveLength(0);
    expect(filterTrigger().querySelector("[data-decisions-filter-count]")).toBeNull();
    // Unified folder dropdown replaces the horizontal folder tabs and View dropdown.
    expect(container.querySelector("[data-inbox-folder-dropdown]")).not.toBeNull();
    expect(container.querySelector("[data-attention-view-menu]")).toBeNull();
    expect(container.querySelector("[data-needs-you-summary]")).toBeNull();
    expect(container.querySelector("[data-decision-paginator]")?.textContent).toContain("1 of 2");
    expect(container.querySelector("[data-decision-columns-resizer]")).not.toBeNull();
    // Stale group is omitted in 3-column mode.
    expect(container.textContent).not.toContain("Withdraw all stale");

    // Switching grouping via the dedicated Group popover renders foldable headers.
    const groupTrigger = container.querySelector<HTMLButtonElement>("[data-decisions-group-trigger]")!;
    expect(groupTrigger).not.toBeNull();
    await act(async () => groupTrigger.click());
    await flush();
    const byAgent = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-group-options="three-column"] button'))
      .find((button) => button.textContent?.includes("By agent"));
    expect(byAgent).toBeDefined();
    await act(async () => byAgent!.click());
    await flush();

    const headers = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-decision-group-header]"));
    expect(headers.map((el) => el.dataset.decisionGroupHeader)).toEqual(["Chief of Staff", "QA Runner"]);
    expect(window.localStorage.getItem("paperclip:decision-inbox:group-by:v1")).toBe("agent");

    // Clicking a group header folds its rows.
    await act(async () => headers[0].click());
    expect(headers[0].getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(1);

    // Archived view keeps the same 3-column layout without a giant Archived heading.
    await visit("/decisions?view=archived", true);
    await vi.waitFor(() => expect(container.querySelector("[data-inbox-folder-dropdown]")?.textContent).toContain("Archived"));
    expect(container.querySelector("h1")).toBeNull();
  });

  it("indexes agents by name once for originAgentName sender fallback and clamps saved list width to preserve the reading pane", async () => {
    window.localStorage.setItem("paperclip:decision-inbox:list-width:v1", "640");
    const agentCount = 120;
    fixture.agents = Array.from({ length: agentCount }, (_, i) => ({
      id: `agent-${i}`,
      name: `Worker ${i}`,
      icon: "code",
    })) as Agent[];
    fixture.byView = {
      mine: Array.from({ length: 80 }, (_, i) => ({
        ...card(`row-${i}`, i),
        requester: null,
        originAgentName: `Worker ${i % agentCount}`,
      })),
    };

    const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return (this as HTMLElement).hasAttribute("data-decision-columns") ? 800 : 0;
      },
    });

    const originalValues = Map.prototype.values;
    let agentMapScans = 0;
    const valuesSpy = vi.spyOn(Map.prototype, "values").mockImplementation(function (this: Map<unknown, unknown>) {
      if (this.size === agentCount && this.has("agent-0")) {
        agentMapScans += 1;
        if (agentMapScans > 4) {
          throw new Error("Exceeded agent map scan budget (4)");
        }
      }
      return originalValues.call(this);
    });

    try {
      await visit("/decisions", true);
      await vi.waitFor(() =>
        expect(container.querySelectorAll("[data-decision-row]")).toHaveLength(40),
      );

      // Sender resolution uses a memoized name index instead of scanning agentMap per row.
      expect(agentMapScans).toBeLessThanOrEqual(4);
      expect(container.querySelector("[data-decision-row]")?.textContent).toContain("Worker 0");

      // Saved 640px list width clamps to containerWidth (800) - MIN_DETAIL_WIDTH (380) = 420px.
      const columns = container.querySelector<HTMLElement>("[data-decision-columns]");
      const resizer = container.querySelector<HTMLElement>("[data-decision-columns-resizer]");
      expect(columns?.style.getPropertyValue("--inbox-list-width")).toBe("420px");
      expect(resizer?.getAttribute("aria-valuenow")).toBe("420");
    } finally {
      valuesSpy.mockRestore();
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });
});
