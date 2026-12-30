import { describe, expect, it, vi } from "vitest";
import { companyAccessIsolation } from "./company-access-flow.js";
import type { CompanyAccessFixture, CreatedIsolationTask, IsolationWorkspace } from "./company-access-contract.js";
import type { JourneyContext, JourneyEvidence, TargetSession } from "./types.js";
vi.mock("@playwright/test", () => ({ expect: Object.assign(
  (locator: { visible: boolean; readyAfter?: number; text?: string }) => ({
    async toBeVisible(options?: { timeout?: number }) {
      expect(options?.timeout ?? 5000).toBeGreaterThanOrEqual(locator.readyAfter ?? 0);
      expect(locator.visible).toBe(true);
    },
    async toContainText(value: string) { expect(locator.text).toContain(value); },
  }), { poll: (read: () => Promise<unknown>) => ({ async toBe(value: unknown) { expect(await read()).toBe(value); } }) },
) }));
function system(options: {
  headingDelay?: number;
  failTaskNavigation?: boolean;
  newPrimaryRun?: boolean;
  retryableHistorical?: boolean;
  changedHistorical?: boolean;
  detailUnavailable?: boolean;
  failedArrival?: "primary" | "secondary";
  secondaryEntry?: "no_links" | "missing" | "duplicate" | "label" | "duplicate_on_rescan";
} = {}) {
  const primary: IsolationWorkspace = { stackId: "one", stackSlug: "one", companyId: "company-one", origin: "https://one.example.test", displayName: "One", issuePrefix: "ONE" };
  const secondary: IsolationWorkspace = { stackId: "two", stackSlug: "two", companyId: "company-two", origin: "https://two.example.test", displayName: "Two", issuePrefix: "TWO" };
  const workspaces = { primary, secondary }, actors = { primary: { kind: "agent" as const, id: "agent-one", companyId: primary.companyId }, secondary: { kind: "agent" as const, id: "agent-two", companyId: secondary.companyId } };
  const tasks = new Map<string, CreatedIsolationTask>(); let next = 0, current = new URL(primary.origin), menu = false, created = false;
  const task = (scope: "primary" | "secondary", title: string, description: string, agentId: string | null) => {
    const value: CreatedIsolationTask = { id: `task-${++next}`, companyId: workspaces[scope].companyId, title, description, identifier: `${workspaces[scope].issuePrefix}-${next}`,
      createdByAgentId: agentId, createdByUserId: agentId ? null : "owner", status: "backlog", assigneeAgentId: null, assigneeUserId: null };
    tasks.set(value.id, value); return structuredClone(value);
  };
  const historical = { id: "historical", companyId: primary.companyId, agentId: actors.primary.id,
    status: options.retryableHistorical ? "failed" : "succeeded", runtimeMode: "native",
    nativePhase: options.retryableHistorical ? "retryable_failure" : "committed",
    nativePhaseUpdatedAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
    startedAt: "2026-11-01T11:00:00.000Z", finishedAt: "2026-11-01T12:00:00.000Z" };
  // The real list projection omits runtimeMode, nativePhase and nativePhaseUpdatedAt.
  const listed = (id = historical.id) => {
    const { runtimeMode: _runtime, nativePhase: _phase, nativePhaseUpdatedAt: _phaseAt, ...row } = historical;
    return { ...row, id };
  };
  const apis = Object.fromEntries((["primary", "secondary"] as const).map(scope => [scope, {
    origin: workspaces[scope].origin,
    async post(_route: string, body: { title: string; description: string }) { return task(scope, body.title, body.description, null); },
    async get(route: string) {
      const url = new URL(route, workspaces[scope].origin);
      if (url.pathname === "/api/companies") return [{ id: workspaces[scope].companyId }];
      if (url.pathname.endsWith("/heartbeat-runs")) return scope === "secondary" ? [] : [listed(), ...(created && options.newPrimaryRun ? [listed("new-outside-task")] : [])];
      if (url.pathname.startsWith("/api/heartbeat-runs/")) {
        if (options.detailUnavailable) throw new Error("detail_unavailable");
        const id = url.pathname.split("/").at(-1)!;
        return { ...historical, id, ...(created && options.changedHistorical ? {
          nativePhaseUpdatedAt: "2026-11-02T12:00:00.000Z", updatedAt: "2026-11-02T12:00:00.000Z", finishedAt: "2026-11-02T12:00:00.000Z",
        } : {}) };
      }
      if (url.pathname.endsWith("/issues")) return [...tasks.values()].filter(row => row.companyId === workspaces[scope].companyId && row.title.includes(url.searchParams.get("q") ?? ""));
      if (url.pathname.endsWith("/runs")) return [];
      const row = tasks.get(url.pathname.split("/").at(-1)!);
      if (!row || row.companyId !== workspaces[scope].companyId) throw new Error("wrong_fixture_scope");
      return structuredClone(row);
    },
  }])) as unknown as { primary: JourneyContext["api"]; secondary: JourneyContext["api"] };
  let secondaryMenuReads = 0;
  const headingDelay = options.headingDelay;
  const page = {
    async goto(url: string) {
      if (options.failTaskNavigation && url.includes("/issues/")) throw new Error("Private navigation error");
      current = new URL(url);
    }, url: () => current.href, async reload() {},
    async waitForURL(accept: (url: URL) => boolean) {
      if (options.failedArrival && current.origin === workspaces[options.failedArrival].origin) {
        throw new Error("Browser navigation error with private URL");
      }
      expect(accept(current)).toBe(true);
    },
    getByRole(role: string, options: { name: string }) {
      const workspace = current.origin === primary.origin ? primary : secondary;
      return { readyAfter: role === "heading" ? headingDelay : 0, visible: role === "button" ? options.name === `Open ${workspace.displayName} organization switcher`
        : [...tasks.values()].some(row => row.companyId === workspace.companyId && row.title === options.name), async click() { menu = true; } };
    },
    locator() { return { async all() {
      if (!menu || options.secondaryEntry === "no_links") return [];
      const duplicateOnRescan = options.secondaryEntry === "duplicate_on_rescan"
        && current.origin === primary.origin && ++secondaryMenuReads === 2;
      const rows = options.secondaryEntry === "missing" ? [primary]
        : options.secondaryEntry === "duplicate" || duplicateOnRescan ? [primary, secondary, secondary]
          : [primary, secondary];
      return rows.map(workspace => ({
        visible: true, text: workspace === secondary && options.secondaryEntry === "label" ? "Private unexpected label" : workspace.displayName,
        async isVisible() { return true; }, async getAttribute() { return `https://portal.example.test/stacks/${workspace.stackSlug}/enter`; },
        async click() { current = new URL(workspace.origin); menu = false; },
      }));
    } }; },
  } as unknown as JourneyContext["page"];
  const fixture: CompanyAccessFixture = {
    portalOrigin: "https://portal.example.test", primary, secondary, secondaryApi: apis.secondary, restrictedActors: actors,
    async createSecondaryTask(title, description) { return task("secondary", title, description, null); },
    async restrictedRequest(actor, scope, _method, issueId) {
      if (actor !== scope) return { status: 403, contentLeaked: false, task: null };
      const row = tasks.get(issueId)!; return { status: 200, contentLeaked: false, task: { id: row.id, companyId: row.companyId, description: row.description } };
    },
    async restrictedCreate(actor, scope, title, description) {
      if (actor !== scope) return { status: 403, contentLeaked: false, task: null };
      created = true; return { status: 201, contentLeaked: false, task: task(scope, title, description, actors[actor].id) };
    },
    async revokeCredentials() { return { revoked: true, deniedStatuses: { primary: 401, secondary: 401 } }; },
  };
  const context = { page, api: apis.primary, company: { id: primary.companyId, issuePrefix: primary.issuePrefix }, fixtures: { companyAccess: fixture } } as JourneyContext;
  const evidence = { checks: [] } as unknown as JourneyEvidence;
  const session = { async own() {} } as unknown as TargetSession;
  return { context, evidence, session };
}
describe("isolation workspace switch diagnostics", () => {
  it("waits for a cold task heading on entry and reload", async () => {
    const f = system({ headingDelay: 8000 });
    await companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence);
    expect(f.evidence.checks).toContainEqual({ id: "workspace-data-scoped", passed: true });
  });
  it("distinguishes task navigation from a missing heading", async () => {
    const f = system({ failTaskNavigation: true });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence))
      .rejects.toMatchObject({ code: "isolation_secondary_switch_task_navigation_failed" });
  });
  it("fails closed if the secondary heading never renders", async () => {
    const f = system({ headingDelay: Infinity });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence))
      .rejects.toMatchObject({ code: "isolation_secondary_switch_task_heading_failed" });
  });
  it("continues with the entry from the successful observation", async () => {
    const f = system({ secondaryEntry: "duplicate_on_rescan" });
    await companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence);
    expect(f.evidence.checks).toContainEqual({ id: "cloud-workspace-switch-and-return", passed: true });
  });
  it.each(["no_links", "missing", "duplicate", "label"] as const)("diagnoses a secondary entry failure with %s", async secondaryEntry => {
    const f = system({ secondaryEntry });
    const code = `isolation_secondary_switch_entry_${secondaryEntry}_failed`;
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence)).rejects.toMatchObject({
      outcome: "failed",
      code,
      message: code,
    });
    expect(f.evidence.checks).toEqual([{ id: "isolation-owner-resource-controls", passed: true }]);
  });
  it.each(["primary", "secondary"] as const)("identifies a failed arrival at the %s workspace", async destination => {
    const f = system({ failedArrival: destination });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence)).rejects.toMatchObject({
      outcome: "failed",
      code: `isolation_${destination}_switch_arrival_failed`,
      message: `isolation_${destination}_switch_arrival_failed`,
    });
    expect(f.evidence.checks).toEqual([{ id: "isolation-owner-resource-controls", passed: true }]);
  });
});
describe("isolation agent work observation", () => {
  it("rejects a new primary run outside all four owned tasks", async () => {
    const f = system({ newPrimaryRun: true });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence)).rejects.toThrow("no_agent_work");
    expect(f.evidence.checks).toContainEqual({ id: "no-agent-work", passed: false });
  });
  it("accepts unchanged historical primary runs and zero work on owned tasks", async () => {
    const f = system(); await companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence);
    expect(f.evidence.checks).toContainEqual({ id: "no-agent-work", passed: true });
  });
  it("blocks retryable native history even when its terminal list row omits native phase", async () => {
    const f = system({ retryableHistorical: true });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence)).rejects.toThrow("isolation_primary_run_baseline_unproven");
    expect(f.evidence.checks).toEqual([]);
  });
  it("rejects resumed work that finishes under the same historical run ID", async () => {
    const f = system({ changedHistorical: true });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence)).rejects.toThrow("no_agent_work");
    expect(f.evidence.checks).toContainEqual({ id: "no-agent-work", passed: false });
  });
  it("cannot qualify without the historical run detail", async () => {
    const f = system({ detailUnavailable: true });
    await expect(companyAccessIsolation(f.context, f.session, "journey-123-abcd1234", f.evidence)).rejects.toThrow();
    expect(f.evidence.checks).toEqual([]);
  });
});
