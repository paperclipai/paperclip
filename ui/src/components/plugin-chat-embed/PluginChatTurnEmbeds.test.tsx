// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, IssuePluginChatEmbed, LiveEvent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { agentsApi } from "@/api/agents";
import { api } from "@/api/client";
import { environmentsApi } from "@/api/environments";
import { heartbeatsApi, type LiveRunForIssue } from "@/api/heartbeats";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { pluginChatEmbedsApi } from "@/api/pluginChatEmbeds";
import type { PluginSlotContext, ResolvedPluginSlot } from "@/plugins/slots";
import {
  PluginChatEmbedProvider,
  pluginSidePanelIdFor,
  usePluginChatEmbeds,
} from "./PluginChatEmbedContext";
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
  let apiGet: MockInstance<typeof api.get>;

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }

  async function renderTree({
    runIds,
    activeSidePanelPluginId = null,
    dockableSidePanelIds,
    onDockToSidePanel,
    onReturnToChatFromSidePanel,
    extra,
  }: {
    runIds: string[];
    activeSidePanelPluginId?: string | null;
    dockableSidePanelIds?: ReadonlySet<string>;
    onDockToSidePanel?: (panelId: string) => void;
    onReturnToChatFromSidePanel?: (panelId: string) => void;
    extra?: React.ReactNode;
  }) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginChatEmbedProvider
            issue={issue}
            activeSidePanelPluginId={activeSidePanelPluginId}
            dockableSidePanelIds={dockableSidePanelIds}
            onDockToSidePanel={onDockToSidePanel}
            onReturnToChatFromSidePanel={onReturnToChatFromSidePanel}
          >
            {extra}
            {runIds.map((runId) => (
              <div key={runId} data-testid={`turn-${runId}`}>
                <PluginChatTurnEmbeds runId={runId} />
              </div>
            ))}
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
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
    apiGet = vi.spyOn(api, "get").mockResolvedValue({ available: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  it("mounts only the latest turn live with hostInline context after availability check and collapses earlier turns", async () => {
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

    // Availability was checked for the latest live turn's selected slot.
    expect(apiGet).toHaveBeenCalledWith(
      "/plugins/plugin-uuid/api/agents/agent-1/browser/availability?runId=run-2&issueId=issue-1",
      expect.objectContaining({ cache: "no-store" }),
    );

    // Earlier turn is collapsed and does not mount a live viewer.
    expect(turn1.querySelector('[data-testid="plugin-chat-embed-collapsed"]')).not.toBeNull();
    expect(turn1.querySelector('[data-testid="mounted-desktop"]')).toBeNull();

    // Latest turn defaults to Browser (highest lastSeq) with hostInline renderEnvironment.
    const mountedBrowser = turn2.querySelector('[data-testid="mounted-browser"]');
    expect(mountedBrowser).not.toBeNull();
    expect(mountedBrowser?.getAttribute("data-render-env")).toBe("hostInline");
    expect(mountedBrowser?.getAttribute("data-entity-id")).toBe("agent-1");

    // Switching inline to Desktop checks desktop availability before mounting.
    const desktopTab = [...turn2.querySelectorAll('button[role="tab"]')].find(
      (btn) => btn.textContent === "Desktop",
    ) as HTMLButtonElement;
    await act(async () => {
      desktopTab.click();
    });
    await flush();
    expect(apiGet).toHaveBeenCalledWith(
      "/plugins/plugin-uuid/api/agents/agent-1/desktop/availability?runId=run-2&issueId=issue-1",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(turn2.querySelector('[data-testid="mounted-desktop"]')).not.toBeNull();
    expect(turn2.querySelector('[data-testid="mounted-browser"]')).toBeNull();

    // Clicking "Show live view" on turn 1 transfers singleton live ownership to turn 1.
    const showLiveButton = turn1.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      showLiveButton.click();
    });
    await flush();
    expect(turn1.querySelector('[data-testid="mounted-desktop"]')).not.toBeNull();
    expect(turn2.querySelector('[data-testid="plugin-chat-embed-collapsed"]')).not.toBeNull();
  });

  it("does not mount unavailable views and supports retrying availability or switching tabs", async () => {
    listEmbeds.mockResolvedValue([
      {
        runId: "run-1",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 5,
        recordedAt: "2026-01-01T00:01:00.000Z",
      },
    ]);
    let browserReady = false;
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes("/browser/availability")) return { available: browserReady };
      if (path.includes("/desktop/availability")) return { available: true };
      return { available: false };
    });

    await renderTree({ runIds: ["run-1"] });

    // Browser is unavailable -> never mounts PluginSlotMount, shows retryable state.
    expect(container.querySelector('[data-testid="mounted-browser"]')).toBeNull();
    expect(container.querySelector('[data-testid="plugin-chat-embed-unavailable"]')?.textContent)
      .toContain("Browser is not currently available.");

    // Retry while now available -> mounts Browser.
    browserReady = true;
    const retryBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Retry"),
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="mounted-browser"]')).not.toBeNull();
  });

  it("yields live mount when docked, hides dock button for non-dockable agents, and returns to chat on demand", async () => {
    listEmbeds.mockResolvedValue([
      {
        runId: "run-old",
        agentId: "agent-old",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 1,
        recordedAt: "2026-01-01T00:00:01.000Z",
      },
      {
        runId: "run-1",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 2,
        recordedAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    const onDock = vi.fn();
    const onReturn = vi.fn();
    const panelId = pluginSidePanelIdFor("example.live-view", "browser", "agent-1");
    const dockableIds = new Set([panelId]);

    await renderTree({
      runIds: ["run-old", "run-1"],
      activeSidePanelPluginId: null,
      dockableSidePanelIds: dockableIds,
      onDockToSidePanel: onDock,
      onReturnToChatFromSidePanel: onReturn,
    });

    // Earlier agent's card cannot dock to the side panel.
    const oldTurn = container.querySelector('[data-testid="turn-run-old"]')!;
    expect(oldTurn.querySelector('button[aria-label="Dock Browser to side panel"]')).toBeNull();

    // Current agent's card can dock.
    const currentTurn = container.querySelector('[data-testid="turn-run-1"]')!;
    const dockBtn = currentTurn.querySelector('button[aria-label="Dock Browser to side panel"]') as HTMLButtonElement;
    await act(async () => {
      dockBtn.click();
    });
    expect(onDock).toHaveBeenCalledWith(panelId);

    // Re-render with the side panel owning this plugin panel: inline card yields.
    await renderTree({
      runIds: ["run-old", "run-1"],
      activeSidePanelPluginId: panelId,
      dockableSidePanelIds: dockableIds,
      onDockToSidePanel: onDock,
      onReturnToChatFromSidePanel: onReturn,
    });
    expect(currentTurn.querySelector('[data-testid="mounted-browser"]')).toBeNull();
    expect(currentTurn.textContent).toContain("Open in side panel");

    const showInChatBtn = [...currentTurn.querySelectorAll("button")].find((b) =>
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
    await flush();

    expect(container.querySelector('[data-testid="mounted-browser"]')).not.toBeNull();
  });

  it("polls while disconnected during an active run and recovers embeds when reconnecting after run completion", async () => {
    vi.useFakeTimers();
    pluginState.connected = false;
    pluginState.healthy = false;
    listRuns.mockResolvedValue([{ id: "run-outage", agentId: "agent-1", status: "running" } as LiveRunForIssue]);
    listEmbeds.mockResolvedValueOnce([]);
    listEmbeds.mockResolvedValueOnce([
      {
        runId: "run-outage",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 4,
        recordedAt: "2026-01-01T00:05:00.000Z",
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginChatEmbedProvider issue={issue}>
            <PluginChatTurnEmbeds runId="run-outage" />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.querySelector('[data-testid="mounted-browser"]')).toBeNull();

    // Disconnected fallback interval refreshes embeds while the run is still active.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_050);
    });
    expect(listEmbeds.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('[data-testid="mounted-browser"]')).not.toBeNull();

    // Simulate run finishing during a disconnect and then reconnecting with no active runs.
    const callsBeforeReconnect = listEmbeds.mock.calls.length;
    listRuns.mockResolvedValue([]);
    listEmbeds.mockResolvedValue([
      {
        runId: "run-outage",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 4,
        recordedAt: "2026-01-01T00:05:00.000Z",
      },
      {
        runId: "run-post",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "desktop",
        lastSeq: 9,
        recordedAt: "2026-01-01T00:06:00.000Z",
      },
    ]);
    pluginState.connected = true;
    pluginState.healthy = true;
    pluginState.epoch = 1;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginChatEmbedProvider issue={issue}>
            <PluginChatTurnEmbeds runId="run-post" />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(listEmbeds.mock.calls.length).toBeGreaterThan(callsBeforeReconnect);
    expect(container.querySelector('[data-testid="mounted-desktop"]')).not.toBeNull();
  });

  it("keeps driver-filtered grouping linear at realistic scale and referentially stable across unrelated re-renders", async () => {
    const driverSlot = {
      ...browserSlot,
      agentEnvironmentDriver: "computer-vm",
    } as ResolvedPluginSlot;
    pluginState.slots = [driverSlot];

    const AGENT_COUNT = 50;
    const ENV_COUNT = 200;
    const EMBED_COUNT = 256;

    type ListedEnvironment = Awaited<ReturnType<typeof environmentsApi.list>>[number];
    type AgentDetail = Awaited<ReturnType<typeof agentsApi.get>>;
    const environments: ListedEnvironment[] = Array.from({ length: ENV_COUNT }, (_, idx) => ({
      id: `env-${idx}`,
      companyId: "company-1",
      name: `Env ${idx}`,
      driver: idx % 2 === 0 ? "plugin" : "local",
      pluginDriver: idx % 2 === 0 ? { pluginKey: "example.live-view", driverKey: "computer-vm" } : null,
    })) as unknown as ListedEnvironment[];

    const agentById = new Map<string, AgentDetail>();
    for (let i = 0; i < AGENT_COUNT; i += 1) {
      agentById.set(`agent-${i}`, {
        id: `agent-${i}`,
        companyId: "company-1",
        defaultEnvironmentId: i === 0 ? null : `env-${i * 2}`,
      } as unknown as AgentDetail);
    }

    const embeds: IssuePluginChatEmbed[] = Array.from({ length: EMBED_COUNT }, (_, idx) => ({
      runId: `run-${idx}`,
      agentId: `agent-${idx % AGENT_COUNT}`,
      pluginKey: "example.live-view",
      slotId: "browser",
      lastSeq: idx + 1,
      recordedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, idx)).toISOString(),
    }));

    listEmbeds.mockResolvedValue(embeds);
    vi.spyOn(agentsApi, "get").mockImplementation(async (agentId: string) => agentById.get(agentId)!);
    vi.spyOn(environmentsApi, "list").mockResolvedValue(environments);
    vi.spyOn(instanceSettingsApi, "get").mockResolvedValue({
      defaultEnvironmentId: "env-0",
    } as Awaited<ReturnType<typeof instanceSettingsApi.get>>);

    let parseCalls = 0;
    const originalDateParse = Date.parse;
    vi.spyOn(Date, "parse").mockImplementation((value: string) => {
      parseCalls += 1;
      if (parseCalls > EMBED_COUNT * 4) {
        throw new Error(`Runaway grouping work: Date.parse called ${parseCalls} times`);
      }
      return originalDateParse(value);
    });

    const observedGroupMaps: Array<ReadonlyMap<string, unknown>> = [];
    function Probe() {
      const { groupsByRunId } = usePluginChatEmbeds();
      observedGroupMaps.push(groupsByRunId);
      return null;
    }

    await renderTree({ runIds: [], extra: <Probe /> });
    const populatedMap = observedGroupMaps.at(-1)!;
    expect(populatedMap.size).toBe(EMBED_COUNT);

    // Re-render parent without changing any query data: groupsByRunId must keep exact reference
    // and perform zero extra Date.parse work (useQueries array instability must not bust memo).
    const parseCallsBeforeRerender = parseCalls;
    await renderTree({ runIds: [], extra: <Probe /> });
    expect(observedGroupMaps.at(-1)).toBe(populatedMap);
    expect(parseCalls).toBe(parseCallsBeforeRerender);
  });

  it("recovers embeds posted during an active run's pre-subscription window when stream becomes healthy, while skipping self-invalidation on idle initial socket settlement", async () => {
    // 1. Active run starts while stream.healthy is initially false -> post-subscription recovery fetches missed card
    pluginState.connected = true;
    pluginState.healthy = false;
    pluginState.epoch = 0;
    listRuns.mockResolvedValue([{ id: "run-active", agentId: "agent-1", status: "running" } as LiveRunForIssue]);
    listEmbeds.mockResolvedValueOnce([]).mockResolvedValue([
      {
        runId: "run-active",
        agentId: "agent-1",
        pluginKey: "example.live-view",
        slotId: "browser",
        lastSeq: 1,
        recordedAt: "2026-01-01T00:01:00.000Z",
      },
    ]);

    await renderTree({ runIds: ["run-active"] });
    expect(listEmbeds).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="mounted-browser"]')).toBeNull();

    // Stream subscription becomes healthy for run-active -> recovers once and does not loop
    pluginState.healthy = true;
    pluginState.epoch = 1;
    await renderTree({ runIds: ["run-active"] });
    expect(listEmbeds).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="mounted-browser"]')).not.toBeNull();

    await renderTree({ runIds: ["run-active"] });
    expect(listEmbeds).toHaveBeenCalledTimes(2);

    // 2. Idle task (no active runs) settling connected: false -> true on initial mount does 0 extra fetches
    const idleIssue = { ...issue, id: "issue-idle" } as Issue;
    listRuns.mockResolvedValue([]);
    listEmbeds.mockClear();
    pluginState.connected = false;
    pluginState.healthy = false;

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginChatEmbedProvider issue={idleIssue}>
            <div />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(listEmbeds).toHaveBeenCalledTimes(1);

    pluginState.connected = true;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginChatEmbedProvider issue={idleIssue}>
            <div />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(listEmbeds).toHaveBeenCalledTimes(1);
  });
});
