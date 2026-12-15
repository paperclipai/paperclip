// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, IssuePluginChatEmbed, LiveEvent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { heartbeatsApi, type LiveRunForIssue } from "@/api/heartbeats";
import { pluginChatEmbedsApi } from "@/api/pluginChatEmbeds";
import type { PluginSlotContext, ResolvedPluginSlot } from "@/plugins/slots";
import { PluginChatEmbedProvider, pluginSidePanelIdFor } from "./PluginChatEmbedContext";
import { PluginChatTurnEmbeds } from "./PluginChatTurnEmbeds";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pluginState = vi.hoisted(() => ({
  connected: true,
  slots: [] as ResolvedPluginSlot[],
  healthy: true,
  epoch: 0,
  handler: null as ((event: LiveEvent) => void) | null,
  errorMessage: null as string | null,
  isLoading: false,
  mounted: [] as Array<{ slotId: string; context: PluginSlotContext }>,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({
    slots: pluginState.slots,
    isLoading: pluginState.isLoading,
    errorMessage: pluginState.errorMessage,
    error: null,
    retry: () => {},
  }),
  PluginSlotMount: ({ slot, context }: { slot: ResolvedPluginSlot; context: PluginSlotContext }) => {
    pluginState.mounted.push({ slotId: slot.id, context });
    return (
      <div
        data-testid={`mounted-${slot.id}`}
        data-entity-id={context.entityId ?? ""}
        data-render-env={context.renderEnvironment?.environment ?? ""}
      >
        {slot.displayName} mounted
      </div>
    );
  },
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTaskRunLiveUpdates: vi.fn(() => pluginState.connected),
  useTranscriptLiveStream: (
    _ids: string[],
    _options: unknown,
    handler: (event: LiveEvent) => void,
  ) => {
    pluginState.handler = handler;
    return { healthy: pluginState.healthy, epoch: pluginState.epoch };
  },
}));

const browserSlot = {
  pluginId: "plugin-uuid",
  pluginKey: "example.live-view",
  pluginDisplayName: "Agent computers",
  pluginVersion: "1.0.0",
  type: "detailTab",
  id: "browser",
  displayName: "Browser",
  exportName: "BrowserTab",
  entityTypes: ["agent"],
  taskSidePanel: {
    availabilityPath: "/agents/:entityId/browser/availability",
    activation: { namespace: "example.computer", activityKey: "view.opened" },
  },
  chatEmbed: {
    availabilityPath: "/agents/:entityId/browser/availability",
    activation: { namespace: "example.computer", activityKey: "view.opened" },
    preferInline: true,
  },
} as ResolvedPluginSlot;

const desktopSlot = {
  pluginId: "plugin-uuid",
  pluginKey: "example.live-view",
  pluginDisplayName: "Agent computers",
  pluginVersion: "1.0.0",
  type: "detailTab",
  id: "desktop",
  displayName: "Desktop",
  exportName: "DesktopTab",
  entityTypes: ["agent"],
  taskSidePanel: {
    availabilityPath: "/agents/:entityId/desktop/availability",
    activation: { namespace: "example.computer", activityKey: "desktop.used" },
  },
  chatEmbed: {
    availabilityPath: "/agents/:entityId/desktop/availability",
    activation: { namespace: "example.computer", activityKey: "desktop.used" },
    preferInline: true,
  },
} as ResolvedPluginSlot;

const issue = {
  id: "issue-1",
  companyId: "company-1",
  projectId: "project-1",
  assigneeAgentId: "agent-1",
} as Issue;

describe("PluginChatTurnEmbeds", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  let listEmbeds: MockInstance<typeof pluginChatEmbedsApi.list>;
  let listRuns: MockInstance<typeof heartbeatsApi.liveRunsForIssue>;

  async function renderTree({
    runIds,
    activeSidePanelPluginId = null,
    onDockToSidePanel,
    onReturnToChatFromSidePanel,
  }: {
    runIds: string[];
    activeSidePanelPluginId?: string | null;
    onDockToSidePanel?: (panelId: string) => void;
    onReturnToChatFromSidePanel?: (panelId: string) => void;
  }) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginChatEmbedProvider
            issue={issue}
            activeSidePanelPluginId={activeSidePanelPluginId}
            onDockToSidePanel={onDockToSidePanel}
            onReturnToChatFromSidePanel={onReturnToChatFromSidePanel}
          >
            {runIds.map((runId) => (
              <div key={runId} data-testid={`turn-${runId}`}>
                <PluginChatTurnEmbeds runId={runId} />
              </div>
            ))}
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  beforeEach(() => {
    pluginState.slots = [browserSlot, desktopSlot];
    pluginState.isLoading = false;
    pluginState.errorMessage = null;
    pluginState.connected = true;
    pluginState.healthy = false;
    pluginState.epoch = 0;
    pluginState.handler = null;
    pluginState.mounted = [];
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    listEmbeds = vi.spyOn(pluginChatEmbedsApi, "list").mockResolvedValue([]);
    listRuns = vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  it("mounts only the latest turn live with hostInline context and collapses earlier turns", async () => {
    const embeds: IssuePluginChatEmbed[] = [
      {
        runId: "run-1",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "desktop",
        lastSeq: 2,
        recordedAt: "2026-01-01T00:00:01.000Z",
      },
      {
        runId: "run-2",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "desktop",
        lastSeq: 3,
        recordedAt: "2026-01-01T00:01:00.000Z",
      },
      {
        runId: "run-2",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 6,
        recordedAt: "2026-01-01T00:01:02.000Z",
      },
    ];
    listEmbeds.mockResolvedValue(embeds);

    await renderTree({ runIds: ["run-1", "run-2"] });

    const turn1 = container.querySelector('[data-testid="turn-run-1"]')!;
    const turn2 = container.querySelector('[data-testid="turn-run-2"]')!;

    // Earlier turn is collapsed and does not mount a live viewer.
    expect(turn1.querySelector('[data-testid="plugin-chat-embed-collapsed"]')).not.toBeNull();
    expect(turn1.querySelector('[data-testid="mounted-desktop"]')).toBeNull();

    // Latest turn defaults to Browser (highest lastSeq) with hostInline renderEnvironment.
    const mountedBrowser = turn2.querySelector('[data-testid="mounted-browser"]');
    expect(mountedBrowser).not.toBeNull();
    expect(mountedBrowser?.getAttribute("data-render-env")).toBe("hostInline");
    expect(mountedBrowser?.getAttribute("data-entity-id")).toBe("agent-1");

    // Switching inline to Desktop swaps the mounted slot in place.
    const desktopTab = [...turn2.querySelectorAll('button[role="tab"]')].find(
      (btn) => btn.textContent === "Desktop",
    ) as HTMLButtonElement;
    await act(async () => {
      desktopTab.click();
    });
    expect(turn2.querySelector('[data-testid="mounted-desktop"]')).not.toBeNull();
    expect(turn2.querySelector('[data-testid="mounted-browser"]')).toBeNull();

    // Clicking "Show live view" on turn 1 transfers singleton live ownership to turn 1.
    const showLiveButton = turn1.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      showLiveButton.click();
    });
    expect(turn1.querySelector('[data-testid="mounted-desktop"]')).not.toBeNull();
    expect(turn2.querySelector('[data-testid="plugin-chat-embed-collapsed"]')).not.toBeNull();
  });

  it("yields live mount when docked in the side panel and returns to chat on demand", async () => {
    listEmbeds.mockResolvedValue([
      {
        runId: "run-1",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 1,
        recordedAt: "2026-01-01T00:00:01.000Z",
      },
    ]);
    const onDock = vi.fn();
    const onReturn = vi.fn();
    const panelId = pluginSidePanelIdFor("example.live-view", "browser", "agent-1");

    await renderTree({
      runIds: ["run-1"],
      activeSidePanelPluginId: null,
      onDockToSidePanel: onDock,
      onReturnToChatFromSidePanel: onReturn,
    });

    const dockBtn = container.querySelector('button[aria-label="Dock Browser to side panel"]') as HTMLButtonElement;
    await act(async () => {
      dockBtn.click();
    });
    expect(onDock).toHaveBeenCalledWith(panelId);

    // Re-render with the side panel owning this plugin panel: inline card yields.
    await renderTree({
      runIds: ["run-1"],
      activeSidePanelPluginId: panelId,
      onDockToSidePanel: onDock,
      onReturnToChatFromSidePanel: onReturn,
    });
    expect(container.querySelector('[data-testid="mounted-browser"]')).toBeNull();
    expect(container.textContent).toContain("Open in side panel");

    const showInChatBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Show in chat"),
    ) as HTMLButtonElement;
    await act(async () => {
      showInChatBtn.click();
    });
    expect(onReturn).toHaveBeenCalledWith(panelId);
  });

  it("merges live runtime.activity.recorded events mid-run", async () => {
    listEmbeds.mockResolvedValue([]);
    listRuns.mockResolvedValue([{ id: "run-live", agentId: "agent-1", status: "running" } as LiveRunForIssue]);

    await renderTree({ runIds: ["run-live"] });
    expect(container.querySelector('[data-testid="mounted-browser"]')).toBeNull();

    await act(async () => {
      pluginState.handler?.({
        id: 1,
        companyId: "company-1",
        type: "heartbeat.run.event",
        createdAt: "2026-01-01T00:02:00.000Z",
        payload: {
          runId: "run-live",
          agentId: "agent-1",
          issueId: "issue-1",
          seq: 12,
          eventType: "runtime.activity.recorded",
          payload: {
            prpEvent: {
              sourceKind: "runner",
              eventType: "runtime.activity.recorded",
              payload: { namespace: "example.computer", activityKey: "view.opened" },
            },
          },
        },
      } as unknown as LiveEvent);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.querySelector('[data-testid="mounted-browser"]')).not.toBeNull();
  });
});
