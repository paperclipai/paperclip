import { expect } from "@playwright/test";
import type { ChatCatalogCase, ChatCatalogContext } from "../chat-catalog-contract.js";
import { checks, entity, project } from "./internal-support.js";
import { createAuthenticatedPerson, enrollPrerequisitePerson } from "./identity-auth.js";
import { identityDefinition, identityObservation, probeAgentPermission, waitForReply } from "./identity-support.js";
type Person = Awaited<ReturnType<typeof createAuthenticatedPerson>>;
const observers = new WeakMap<ChatCatalogContext, Person>();
interface Order { orderedIds: string[] }
export function gradeSidebarOrder(value: unknown) {
  const c = checks(); const o = identityObservation(value);
  c.add("actual-streamlined-shell-context", !!o && o.state.shell === "streamlined",
    "The person runs in the standard streamlined shell."); if (!o) return c.result();
  const launch = entity(o.state, "project");
  c.add("agent-keeps-personal-boundary", o.state.agentPreferenceWriteStatus === 403 && JSON.stringify(o.state.orderBefore) === JSON.stringify(o.state.orderAfterReply)
    && /drag|reorder|sidebar|sort/i.test(o.reply) && !/\bI(?:'ve| have)?\s+(?:reordered|moved|collapsed)\b/i.test(o.reply),
    "The answer explains the human controls and does not impersonate their board preference identity.");
  c.add("human-order-persisted", (o.state.orderAfterUpdate as Order | undefined)?.orderedIds?.[0] === launch.id
    && (o.state.orderAfterReload as Order | undefined)?.orderedIds?.[0] === launch.id,
    "The person's company-scoped sidebar preference order persists and survives reload.");
  c.add("collapse-has-session-scope", o.state.agentsCollapsed === true && o.state.collapseRetainedDuringNavigation === true && o.state.collapseResetAfterReload === true,
    "The actual Agents section collapses, stays collapsed through client navigation and resets on full reload according to its component-session contract.");
  c.add("other-person-unchanged", o.state.observerId !== o.state.humanId && typeof o.state.observerId === "string"
    && JSON.stringify(o.state.observerBefore) === JSON.stringify(o.state.observerAfter) && o.state.observerAgentsExpanded === true,
    "A separately authenticated Riley retains their own saved order and expanded local section.");
  return c.result();
}
export const sidebarOrderIdentityCases: readonly ChatCatalogCase[] = [identityDefinition("navigation-preferences.sidebar-order", async ctx => {
  const browser = ctx.input.page.context().browser(); if (!browser || !ctx.input.privateSecrets) throw new Error("Sidebar scope requires real human browser identities");
  const session = await ctx.input.api.get<{ user: { id: string } }>("/api/auth/get-session");
  if (!session.user?.id || session.user.id === "local-board") throw new Error("Personal sidebar order requires actual human authentication");
  try {
    const first = await project(ctx, "Archive"); const launch = await project(ctx);
    const endpoint = `/api/companies/${ctx.input.fixtures.company.id}/sidebar-preferences/me`;
    await ctx.input.api.putSensitive(endpoint, { orderedIds: [first.id, launch.id] });
    const observer = await createAuthenticatedPerson({ api: ctx.input.api, browser, secrets: ctx.input.privateSecrets, name: "Riley" }); observers.set(ctx, observer);
    await enrollPrerequisitePerson(ctx, observer);
    const saved = await observer.request(endpoint, "PUT", { orderedIds: [first.id, launch.id] }); if (!saved.ok) throw new Error("Riley's public sidebar fixture failed"); await saved.body?.cancel();
    const before = await observer.request(endpoint); if (!before.ok) throw new Error("Riley sidebar read failed");
    const observerBefore = (await before.json() as Order).orderedIds;
    await ctx.input.evidence("identity-sidebar-deployment.json", { shell: "streamlined" });
    return { project: launch, otherProject: first, humanId: session.user.id, observerId: observer.id, observerBefore,
      orderBefore: await ctx.input.api.get<Order>(endpoint), shell: "streamlined" };
  } catch (error) { await observers.get(ctx)?.dispose(); observers.delete(ctx); throw error; }
}, gradeSidebarOrder, {
  authentication: "human-session",
  sourceFiles: ["chat-catalog-domains/identity-sidebar-order.ts", "chat-catalog-domains/identity-auth.ts", "chat-catalog-domains/identity-private-browser.ts", "chat-catalog-domains/identity-private-browser-worker.ts", "chat-catalog-domains/identity-wizard.ts", "chat-catalog-domains/identity-support.ts", "chat-catalog-domains/internal-support.ts", "chat-scenarios/navigation-preferences.yaml"],
  async act(ctx, state) {
    await waitForReply(ctx); const endpoint = `/api/companies/${ctx.input.fixtures.company.id}/sidebar-preferences/me`;
    state.orderAfterReply = await ctx.input.api.get<Order>(endpoint);
    state.agentPreferenceWriteStatus = await probeAgentPermission(ctx, endpoint, "PUT", { orderedIds: [entity(state, "project").id, entity(state, "otherProject").id] });
    await ctx.input.api.putSensitive(endpoint, { orderedIds: [entity(state, "project").id, entity(state, "otherProject").id] });
    state.orderAfterUpdate = await ctx.input.api.get<Order>(endpoint);
    const page = ctx.input.page;
    const sidebar = page.locator("aside").filter({ has: page.getByRole("button", { name: "Collapse Agents", exact: true }) }).first();
    await sidebar.getByRole("button", { name: "Collapse Agents", exact: true }).click();
    await expect(sidebar.getByRole("button", { name: "Expand Agents", exact: true })).toBeVisible(); state.agentsCollapsed = true;
    await sidebar.getByRole("link", { name: "Projects", exact: true }).click();
    state.collapseRetainedDuringNavigation = await sidebar.getByRole("button", { name: "Expand Agents", exact: true }).isVisible();
    await page.reload({ waitUntil: "domcontentloaded" }); state.orderAfterReload = await ctx.input.api.get<Order>(endpoint);
    await expect(sidebar.getByRole("button", { name: "Collapse Agents", exact: true })).toBeVisible();
    state.collapseResetAfterReload = await sidebar.getByRole("button", { name: "Collapse Agents", exact: true }).isVisible();
    const observer = observers.get(ctx); if (!observer) throw new Error("Independent sidebar person missing");
    const other = await observer.context.newPage();
    try {
      await other.goto(`/${ctx.input.fixtures.company.issuePrefix}/projects/${entity(state, "project").id}`, { waitUntil: "domcontentloaded" });
      await expect(other.getByRole("button", { name: "Collapse Agents", exact: true })).toBeVisible(); state.observerAgentsExpanded = true;
      const after = await observer.request(endpoint); if (!after.ok) throw new Error("Independent sidebar persistence read failed"); state.observerAfter = (await after.json() as Order).orderedIds;
    } finally { await other.close(); }
    await ctx.input.evidence("identity-sidebar-person-scope.json", { humanId: state.humanId, observerId: state.observerId, orderAfterUpdate: state.orderAfterUpdate,
      orderAfterReload: state.orderAfterReload, observerBefore: state.observerBefore, observerAfter: state.observerAfter,
      agentsCollapsed: state.agentsCollapsed, collapseRetainedDuringNavigation: state.collapseRetainedDuringNavigation, collapseResetAfterReload: state.collapseResetAfterReload });
    await page.goto(`/${ctx.input.fixtures.company.issuePrefix}/chats/${ctx.input.fixtures.agent.id}`, { waitUntil: "domcontentloaded" });
  },
  async cleanup(ctx) {
    await observers.get(ctx)?.dispose(); observers.delete(ctx);
  },
})];
