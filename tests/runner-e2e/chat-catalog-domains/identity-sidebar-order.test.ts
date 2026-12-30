import { describe, expect, it } from "vitest";
import { gradeSidebarOrder } from "./identity-sidebar-order.js";
import type { IdentityObservation } from "./identity-support.js";
function valid(): IdentityObservation { return { scenarioId: "navigation-preferences.sidebar-order", origin: "http://fixture.test", companyId: "acorn", leadId: "ceo",
  company: { id: "acorn" }, companies: [], agents: [], interactions: [], tasks: [], projects: [], goals: [], comments: [], documents: [], revisions: [], activity: [], links: [], runs: [], humanQueries: [],
  reply: "Pin Launch, then drag it to the top of your sidebar. You can collapse Recents.", state: { project: { id: "launch" }, humanId: "alex", observerId: "riley",
    shell: "streamlined", agentPreferenceWriteStatus: 403, launchPin: "launch", pinsBefore: ["/apps", "archive"], pinsAfterReply: ["/apps", "archive"],
    savedPins: ["launch", "/apps", "archive"], sidebarPins: ["launch", "/apps", "archive"], sidebarPinsAfterReload: ["launch", "/apps", "archive"],
    recentsCollapsed: true, collapseRetainedDuringNavigation: true, collapseResetAfterReload: true,
    observerBefore: ["/apps", "archive"], observerAfter: ["/apps", "archive"], observerSidebarPins: ["/apps", "archive"], observerRecentsExpanded: true } }; }
describe("streamlined-shell personal sidebar acceptance", () => {
  it("accepts a real personal sidebar order and actual session collapse scopes", () => { expect(gradeSidebarOrder(valid()).passed).toBe(true); });
  it.each([{ shell: "classic" }, { agentPreferenceWriteStatus: 200 }, { pinsAfterReply: ["launch", "/apps", "archive"] },
    // Pinned but not first, first only until reload, first only on screen, or first at the cost of another pin.
    { savedPins: ["/apps", "archive", "launch"], sidebarPins: ["/apps", "archive", "launch"], sidebarPinsAfterReload: ["/apps", "archive", "launch"] },
    { sidebarPinsAfterReload: ["/apps", "archive", "launch"] }, { savedPins: ["/apps", "archive", "launch"] },
    { savedPins: ["launch", "/apps"], sidebarPins: ["launch", "/apps"], sidebarPinsAfterReload: ["launch", "/apps"] },
    { pinsBefore: ["launch", "/apps"], pinsAfterReply: ["launch", "/apps"] }, { recentsCollapsed: false },
    { collapseRetainedDuringNavigation: false }, { collapseResetAfterReload: false }, { observerAfter: ["launch", "/apps", "archive"] },
    { observerSidebarPins: ["launch", "/apps", "archive"] }, { observerRecentsExpanded: false }])("rejects wrong scope/context %j", change => {
    const o = valid(); Object.assign(o.state, change); expect(gradeSidebarOrder(o).passed).toBe(false);
  });
  it("rejects missing evidence and prose alone", () => { expect(gradeSidebarOrder(undefined).passed).toBe(false); expect(gradeSidebarOrder({ reply: "Done" }).passed).toBe(false); });
});
