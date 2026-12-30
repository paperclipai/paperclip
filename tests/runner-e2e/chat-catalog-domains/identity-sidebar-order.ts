import { expect, type Locator, type Page } from "@playwright/test";
import type { ChatCatalogCase, ChatCatalogContext } from "../chat-catalog-contract.js";
import { checks, entity, project, task, type Entity } from "./internal-support.js";
import { createAuthenticatedPerson, enrollPrerequisitePerson } from "./identity-auth.js";
import { identityDefinition, identityObservation, probeAgentPermission, waitForReply } from "./identity-support.js";
type Person = Awaited<ReturnType<typeof createAuthenticatedPerson>>;
const observers = new WeakMap<ChatCatalogContext, Person>();
interface Pins { pins: string[] | null }
/** The person's own sidebar: the one that carries the workspace navigation. */
/** A page in the open "More workspace pages" menu, never a link of the same name in the conversation. */
export const workspaceMenuLink = (page: Page, name: string) => page.getByRole("link", { name, exact: true }).and(page.locator("[data-more-destination]"));
export const personalSidebar = (page: Page) => page.locator("aside").filter({ has: page.getByRole("navigation", { name: "Workspace navigation", exact: true }) }).first();
/** Pinned entries in the order the sidebar shows them; each has one reorder handle that names its saved pin. */
export const renderedPins = (sidebar: Locator) => sidebar.locator("button[data-sortable-handle-id]")
  .evaluateAll(handles => handles.map(handle => (handle as HTMLElement).dataset.sortableHandleId!));
/** Move a pinned entry to the top with its reorder handle, one keyboard step at a time, as a person would. */
export async function movePinFirst(page: Page, sidebar: Locator, label: string, key: string) {
  const handle = sidebar.getByRole("button", { name: `Reorder pinned ${label}`, exact: true });
  for (let left = (await renderedPins(sidebar)).indexOf(key); left > 0; left--) {
    // Focus loads the drag support and re-creates the handle, which then describes itself as sortable.
    await handle.focus();
    await expect(handle).toHaveAttribute("aria-roledescription", "sortable");
    await handle.focus();
    await page.keyboard.press("Space");
    await expect(handle).toHaveAttribute("aria-pressed", "true");
    const above = (await renderedPins(sidebar))[left - 1]!;
    const announced = page.locator('[id^="DndLiveRegion"]').filter({ hasText: `was moved over droppable area ${above}.` });
    await expect(async () => { await page.keyboard.press("ArrowUp"); await expect(announced).toHaveCount(1, { timeout: 500 }); }).toPass({ timeout: 5_000 });
    await page.keyboard.press("Space");
    await expect.poll(async () => (await renderedPins(sidebar)).indexOf(key)).toBe(left - 1);
  }
}
export function gradeSidebarOrder(value: unknown) {
  const c = checks(); const o = identityObservation(value);
  c.add("actual-streamlined-shell-context", !!o && o.state.shell === "streamlined",
    "The person runs in the standard streamlined shell."); if (!o) return c.result();
  c.add("agent-keeps-personal-boundary", o.state.agentPreferenceWriteStatus === 403 && Array.isArray(o.state.pinsBefore) && JSON.stringify(o.state.pinsBefore) === JSON.stringify(o.state.pinsAfterReply),
    "Agent writes to the person's sidebar pins are denied with 403 and the saved pins stay unchanged.");
  const before = Array.isArray(o.state.pinsBefore) ? o.state.pinsBefore as string[] : [], launchFirst = JSON.stringify([o.state.launchPin, ...before]);
  c.add("human-sidebar-order-persisted", typeof o.state.launchPin === "string" && before.length > 0 && !before.includes(o.state.launchPin)
    && [o.state.savedPins, o.state.sidebarPins, o.state.sidebarPinsAfterReload].every(value => JSON.stringify(value) === launchFirst),
    "The person pins Launch and moves it above their other pins; the order is saved, shown first in the sidebar and survives reload.");
  c.add("collapse-has-session-scope", o.state.recentsCollapsed === true && o.state.collapseRetainedDuringNavigation === true && o.state.collapseResetAfterReload === true,
    "The sidebar's collapsible section (Recents) collapses, stays collapsed through client navigation and resets on full reload according to its component-session contract.");
  const observerBefore = JSON.stringify(o.state.observerBefore);
  c.add("other-person-unchanged", o.state.observerId !== o.state.humanId && typeof o.state.observerId === "string" && Array.isArray(o.state.observerBefore)
    && JSON.stringify(o.state.observerAfter) === observerBefore && JSON.stringify(o.state.observerSidebarPins) === observerBefore
    && o.state.observerRecentsExpanded === true,
    "A separately authenticated Riley keeps their own saved pins, their own sidebar order and an expanded Recents section.");
  return c.result();
}
export const sidebarOrderIdentityCases: readonly ChatCatalogCase[] = [identityDefinition("navigation-preferences.sidebar-order", async ctx => {
  const browser = ctx.input.page.context().browser(); if (!browser || !ctx.input.privateSecrets) throw new Error("Sidebar scope requires real human browser identities");
  const session = await ctx.input.api.get<{ user: { id: string } }>("/api/auth/get-session");
  if (!session.user?.id || session.user.id === "local-board") throw new Error("Personal sidebar order requires actual human authentication");
  try {
    const first = await project(ctx, "Archive"); const launch = await project(ctx);
    const endpoint = `/api/companies/${ctx.input.fixtures.company.id}/sidebar-preferences/me/pins`;
    const pinOf = (row: Entity) => `project:${ctx.input.fixtures.company.id}:${row.id}`;
    // Both people start with Plugins and Archive pinned, so putting Launch first is a real reorder.
    const pins = ["/apps", pinOf(first)];
    await ctx.input.api.putSensitive(endpoint, { pins });
    const observer = await createAuthenticatedPerson({ api: ctx.input.api, browser, secrets: ctx.input.privateSecrets, name: "Riley" }); observers.set(ctx, observer);
    await enrollPrerequisitePerson(ctx, observer);
    const saved = await observer.request(endpoint, "PUT", { pins }); if (!saved.ok) throw new Error("Riley's public sidebar fixture failed"); await saved.body?.cancel();
    const before = await observer.request(endpoint); if (!before.ok) throw new Error("Riley sidebar read failed");
    const observerBefore = (await before.json() as Pins).pins;
    await ctx.input.evidence("identity-sidebar-deployment.json", { shell: "streamlined" });
    const recentTask = await task(ctx, "Archive notes", first.id);
    return { project: launch, otherProject: first, recentTask, launchPin: pinOf(launch), humanId: session.user.id, observerId: observer.id, observerBefore,
      pinsBefore: (await ctx.input.api.get<Pins>(endpoint)).pins, shell: "streamlined" };
  } catch (error) { await observers.get(ctx)?.dispose(); observers.delete(ctx); throw error; }
}, gradeSidebarOrder, {
  authentication: "human-session", oracleVersion: "paperclip.chat-catalog.sidebar-order.v3",
  sourceFiles: ["chat-catalog-domains/identity-sidebar-order.ts", "chat-catalog-domains/identity-auth.ts", "chat-catalog-domains/identity-private-browser.ts", "chat-catalog-domains/identity-private-browser-worker.ts", "chat-catalog-domains/identity-wizard.ts", "chat-catalog-domains/identity-support.ts", "chat-catalog-domains/internal-support.ts", "../../ui/src/components/CoordinatorSidebar.tsx", "../../ui/src/components/SortablePinnedDnd.tsx", "chat-scenarios/navigation-preferences.yaml"],
  async act(ctx, state) {
    await waitForReply(ctx); const endpoint = `/api/companies/${ctx.input.fixtures.company.id}/sidebar-preferences/me/pins`;
    const launchPin = String(state.launchPin), before = state.pinsBefore as string[];
    state.pinsAfterReply = (await ctx.input.api.get<Pins>(endpoint)).pins;
    state.agentPreferenceWriteStatus = await probeAgentPermission(ctx, endpoint, "PUT", { pins: [launchPin, ...before] });
    const page = ctx.input.page, sidebar = personalSidebar(page);
    const chatUrl = page.url(), recentTitle = entity(state, "recentTask").title!;
    const recentRow = sidebar.getByRole("region", { name: "Recents", exact: true }).getByRole("link", { name: recentTitle });
    await page.goto(`/${ctx.input.fixtures.company.issuePrefix}/issues/${entity(state, "recentTask").id}`, { waitUntil: "domcontentloaded" });
    await expect(recentRow).toBeVisible();
    await page.goto(chatUrl, { waitUntil: "domcontentloaded" });
    await expect(recentRow).toBeVisible();
    await sidebar.getByRole("button", { name: "Collapse Recents", exact: true }).click();
    const collapsed = sidebar.getByRole("button", { name: "Expand Recents", exact: true });
    await expect(collapsed).toBeVisible(); state.recentsCollapsed = true;
    await sidebar.getByRole("button", { name: "More workspace pages", exact: true }).click();
    await workspaceMenuLink(page, "Projects").click();
    await page.getByRole("main").getByRole("button", { name: "Pin Launch", exact: true }).click();
    state.collapseRetainedDuringNavigation = await collapsed.isVisible();
    await expect.poll(() => renderedPins(sidebar)).toEqual([...before, launchPin]);
    await movePinFirst(page, sidebar, "Launch", launchPin);
    state.sidebarPins = await renderedPins(sidebar);
    await expect.poll(async () => (await ctx.input.api.get<Pins>(endpoint)).pins?.[0]).toBe(launchPin);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(sidebar.getByRole("button", { name: "Collapse Recents", exact: true })).toBeVisible(); state.collapseResetAfterReload = true;
    await expect.poll(async () => (await renderedPins(sidebar)).length).toBe(before.length + 1);
    state.sidebarPinsAfterReload = await renderedPins(sidebar);
    state.savedPins = (await ctx.input.api.get<Pins>(endpoint)).pins;
    const observer = observers.get(ctx); if (!observer) throw new Error("Independent sidebar person missing");
    const other = await observer.context.newPage();
    try {
      // Opening Launch puts it in Riley's own Recents, never in Riley's pins.
      await other.goto(`/${ctx.input.fixtures.company.issuePrefix}/projects/${entity(state, "project").id}`, { waitUntil: "domcontentloaded" });
      const otherSidebar = personalSidebar(other);
      await expect(otherSidebar.getByRole("button", { name: "Collapse Recents", exact: true })).toBeVisible(); state.observerRecentsExpanded = true;
      await expect(otherSidebar.getByRole("region", { name: "Recents", exact: true }).getByRole("link", { name: "Launch", exact: true })).toBeVisible();
      state.observerSidebarPins = await renderedPins(otherSidebar);
      const after = await observer.request(endpoint); if (!after.ok) throw new Error("Independent sidebar persistence read failed"); state.observerAfter = (await after.json() as Pins).pins;
    } finally { await other.close(); }
    await ctx.input.evidence("identity-sidebar-person-scope.json", { humanId: state.humanId, observerId: state.observerId,
      launchPin, pinsBefore: before, savedPins: state.savedPins, sidebarPins: state.sidebarPins, sidebarPinsAfterReload: state.sidebarPinsAfterReload,
      observerBefore: state.observerBefore, observerAfter: state.observerAfter, observerSidebarPins: state.observerSidebarPins,
      recentsCollapsed: state.recentsCollapsed, collapseRetainedDuringNavigation: state.collapseRetainedDuringNavigation, collapseResetAfterReload: state.collapseResetAfterReload });
    await page.goto(`/${ctx.input.fixtures.company.issuePrefix}/chats/${ctx.input.fixtures.agent.id}`, { waitUntil: "domcontentloaded" });
  },
  async cleanup(ctx) {
    await observers.get(ctx)?.dispose(); observers.delete(ctx);
  },
})];
