import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue, IssuePluginChatEmbed } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { ApiError } from "@/api/client";
import { environmentsApi } from "@/api/environments";
import { heartbeatsApi } from "@/api/heartbeats";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { pluginChatEmbedsApi } from "@/api/pluginChatEmbeds";
import { queryViewKind } from "@/components/QueryView";
import { useTaskRunLiveUpdates, useTranscriptLiveStream } from "@/context/LiveUpdatesProvider";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { createLiveQueryRecovery } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import { usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

export interface PluginChatEmbedGroup {
  /** Singleton live-owner key shared across turns for the same agent + plugin. */
  groupKey: string;
  /** Unique key for this card within the thread. */
  cardKey: string;
  runId: string;
  agentId: string;
  pluginKey: string;
  pluginDisplayName: string;
  defaultSlotId: string;
  availableSlots: ResolvedPluginSlot[];
  isLatestForGroup: boolean;
  latestRecordedAt: string;
}

interface PluginChatEmbedContextValue {
  issueId: string | null;
  companyId: string | null;
  projectId: string | null;
  groupsByRunId: ReadonlyMap<string, PluginChatEmbedGroup[]>;
  liveInlineRunByGroup: ReadonlyMap<string, string>;
  dockedSidePanelByGroup: ReadonlyMap<string, string>;
  selectedSlotByCard: Readonly<Record<string, string>>;
  collapsedCards: Readonly<Record<string, boolean>>;
  selectSlot: (cardKey: string, slotId: string) => void;
  activateCard: (groupKey: string, runId: string, cardKey: string, slotId?: string) => void;
  toggleCollapse: (cardKey: string) => void;
  dockToSidePanel: (agentId: string, slot: ResolvedPluginSlot) => void;
}

const EMPTY_GROUPS = new Map<string, PluginChatEmbedGroup[]>();
const EMPTY_STRING_MAP = new Map<string, string>();
const EMPTY_RECORD: Record<string, never> = {};

const defaultContextValue: PluginChatEmbedContextValue = {
  issueId: null,
  companyId: null,
  projectId: null,
  groupsByRunId: EMPTY_GROUPS,
  liveInlineRunByGroup: EMPTY_STRING_MAP,
  dockedSidePanelByGroup: EMPTY_STRING_MAP,
  selectedSlotByCard: EMPTY_RECORD,
  collapsedCards: EMPTY_RECORD,
  selectSlot: () => {},
  activateCard: () => {},
  toggleCollapse: () => {},
  dockToSidePanel: () => {},
};

const PluginChatEmbedContext = createContext<PluginChatEmbedContextValue>(defaultContextValue);

export function pluginSidePanelIdFor(pluginKey: string, slotId: string, agentId: string): string {
  return `plugin:${pluginKey}:${slotId}:${agentId}`;
}

export function parsePluginSidePanelId(panelId: string | null | undefined): {
  pluginKey: string;
  slotId: string;
  agentId: string;
} | null {
  if (!panelId || !panelId.startsWith("plugin:")) return null;
  const parts = panelId.split(":");
  if (parts.length !== 4) return null;
  const [, pluginKey, slotId, agentId] = parts;
  if (!pluginKey || !slotId || !agentId) return null;
  return { pluginKey, slotId, agentId };
}

export function PluginChatEmbedProvider({
  issue,
  enabled = true,
  activeSidePanelPluginId = null,
  onDockToSidePanel,
  onReturnToChatFromSidePanel,
  children,
}: {
  issue: Issue | null | undefined;
  enabled?: boolean;
  activeSidePanelPluginId?: string | null;
  onDockToSidePanel?: (panelId: string) => void;
  onReturnToChatFromSidePanel?: (panelId: string) => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const savedTask = enabled && Boolean(issue && !issue.id.startsWith("chat:"));
  const companyId = issue?.companyId ?? null;
  const issueId = savedTask ? issue!.id : null;
  const projectId = issue?.projectId ?? null;

  const { slots: declaredSlots, errorMessage } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "agent",
    chatEmbed: true,
    companyId,
    enabled: savedTask,
  });

  const embedSlots = useMemo(
    () => declaredSlots.filter((slot) => Boolean(slot.chatEmbed)),
    [declaredSlots],
  );
  const slotsReady = savedTask && embedSlots.length > 0 && !errorMessage;

  const embedsQueryKey = queryKeys.pluginChatEmbeds.list(issueId ?? "pending");
  const { data: embeds = [] } = useQuery({
    queryKey: embedsQueryKey,
    queryFn: ({ signal }) => pluginChatEmbedsApi.list(issueId!, { signal }),
    enabled: slotsReady,
    staleTime: 15_000,
    retry: (failures: number, error: Error) =>
      failures < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
    retryDelay: 1000,
  });

  const connected = useTaskRunLiveUpdates({
    companyId: slotsReady ? companyId : null,
    issueId: issueId ?? undefined,
    issueQueryRef: issueId ?? "pending",
    assigneeAgentId: issue?.assigneeAgentId,
  });

  const { data: liveRuns } = useQuery({
    queryKey: queryKeys.issues.liveRuns(issueId ?? "pending"),
    queryFn: () =>
      readFromIssueChatBootstrap(
        queryClient,
        queryKeys.issues.liveRuns(issueId!),
        issueId!,
        (item) => item.liveRuns,
        () => heartbeatsApi.liveRunsForIssue(issueId!),
      ),
    enabled: slotsReady,
    refetchInterval: connected ? false : 3000,
    retry: (failures: number, error: Error) =>
      failures < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
    retryDelay: 1000,
  });

  const activeRunIds = useMemo(
    () => (liveRuns ?? []).filter((run) => run.status === "running").map((run) => run.id),
    [liveRuns],
  );
  const activeRunIdKey = activeRunIds.join(",");

  const stream = useTranscriptLiveStream(
    slotsReady ? activeRunIds : [],
    { companyId: companyId ?? undefined, enabled: slotsReady && activeRunIds.length > 0 },
    (event) => {
      if (
        !slotsReady
        || !issueId
        || event.companyId !== companyId
        || event.payload.issueId !== issueId
        || event.type !== "heartbeat.run.event"
        || event.payload.eventType !== "runtime.activity.recorded"
      ) return;
      const runId = typeof event.payload.runId === "string" ? event.payload.runId : null;
      const agentId = typeof event.payload.agentId === "string" ? event.payload.agentId : null;
      if (!runId || !agentId) return;
      const native = event.payload.payload as {
        prpEvent?: { eventType?: string; sourceKind?: string; payload?: unknown };
      } | null;
      if (
        native?.prpEvent?.eventType !== "runtime.activity.recorded"
        || native.prpEvent.sourceKind !== "runner"
      ) return;
      const activity = native.prpEvent.payload as { namespace?: unknown; activityKey?: unknown } | null;
      if (
        !activity
        || Object.keys(activity).length !== 2
        || typeof activity.namespace !== "string"
        || typeof activity.activityKey !== "string"
      ) return;
      const matched = embedSlots.filter(
        (slot) =>
          slot.chatEmbed?.activation.namespace === activity.namespace
          && slot.chatEmbed?.activation.activityKey === activity.activityKey,
      );
      if (matched.length === 0) return;
      const seq = typeof event.payload.seq === "number" ? event.payload.seq : Date.now();
      const recordedAt = typeof event.createdAt === "string" ? event.createdAt : new Date().toISOString();
      queryClient.setQueryData<IssuePluginChatEmbed[]>(embedsQueryKey, (previous) => {
        const next = [...(previous ?? [])];
        let changed = false;
        for (const slot of matched) {
          const index = next.findIndex(
            (item) => item.runId === runId && item.pluginKey === slot.pluginKey && item.slotId === slot.id,
          );
          const candidate: IssuePluginChatEmbed = {
            runId,
            agentId,
            pluginKey: slot.pluginKey,
            slotId: slot.id,
            lastSeq: seq,
            recordedAt,
          };
          if (index === -1) {
            next.push(candidate);
            changed = true;
          } else if (seq >= next[index]!.lastSeq) {
            next[index] = candidate;
            changed = true;
          }
        }
        return changed ? next : previous;
      });
    },
  );

  useEffect(() => {
    if (!slotsReady || !issueId || !stream.healthy) return;
    let current = true;
    createLiveQueryRecovery(queryClient, () => current, {
      queryKey: embedsQueryKey,
      exact: true,
    })();
    return () => {
      current = false;
    };
  }, [slotsReady, issueId, activeRunIdKey, stream.healthy, stream.epoch, queryClient]);

  // Resolve environment drivers per distinct agent present in embeds so slot
  // filtering honors `agentEnvironmentDriver` even on multi-agent tasks.
  const needsDriverCheck = embedSlots.some((slot) => Boolean(slot.agentEnvironmentDriver));
  const uniqueAgentIds = useMemo(
    () => (needsDriverCheck ? [...new Set(embeds.map((item) => item.agentId))].sort() : []),
    [needsDriverCheck, embeds],
  );
  const agentQueries = useQueries({
    queries: uniqueAgentIds.map((agentId) => ({
      queryKey: [...queryKeys.agents.detail(agentId), companyId],
      queryFn: () => agentsApi.get(agentId, companyId!),
      enabled: Boolean(slotsReady && companyId && agentId),
    })),
  });
  const anyAgentInherits = agentQueries.some(
    (query) =>
      query.data?.companyId === companyId
      && queryViewKind(query) !== "error"
      && query.data.defaultEnvironmentId == null,
  );
  const instanceSettings = useQuery({
    queryKey: queryKeys.instance.settings,
    queryFn: () => instanceSettingsApi.get(),
    enabled: Boolean(slotsReady && anyAgentInherits),
  });
  const environmentsQuery = useQuery({
    queryKey: queryKeys.environments.list(companyId ?? "pending"),
    queryFn: () => environmentsApi.list(companyId!),
    enabled: Boolean(slotsReady && companyId && uniqueAgentIds.length > 0),
  });

  const allowedSlotsForAgent = useCallback(
    (agentId: string): ResolvedPluginSlot[] => {
      if (!needsDriverCheck) return embedSlots;
      const index = uniqueAgentIds.indexOf(agentId);
      const agentQuery = index >= 0 ? agentQueries[index] : undefined;
      const agent =
        agentQuery?.data?.companyId === companyId && queryViewKind(agentQuery) !== "error"
          ? agentQuery.data
          : undefined;
      const inherits = Boolean(agent && agent.defaultEnvironmentId == null);
      const environmentId =
        agent?.defaultEnvironmentId
        ?? (inherits && queryViewKind(instanceSettings) !== "error"
          ? instanceSettings.data?.defaultEnvironmentId
          : null);
      const environment =
        environmentId && queryViewKind(environmentsQuery) !== "error"
          ? environmentsQuery.data?.find((item) => item.id === environmentId)
          : undefined;
      return embedSlots.filter(
        (slot) =>
          !slot.agentEnvironmentDriver
          || (environment?.driver === "plugin"
            && environment.pluginDriver?.pluginKey === slot.pluginKey
            && environment.pluginDriver?.driverKey === slot.agentEnvironmentDriver),
      );
    },
    [needsDriverCheck, embedSlots, uniqueAgentIds, agentQueries, companyId, instanceSettings, environmentsQuery],
  );

  // Per-thread UI state resets when switching issues.
  const [selectedRunByGroup, setSelectedRunByGroup] = useState<Record<string, string>>({});
  const [selectedSlotByCard, setSelectedSlotByCard] = useState<Record<string, string>>({});
  const [collapsedCards, setCollapsedCards] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setSelectedRunByGroup({});
    setSelectedSlotByCard({});
    setCollapsedCards({});
  }, [issueId]);

  const { groupsByRunId, latestRunByGroup } = useMemo(() => {
    if (!slotsReady || embeds.length === 0) {
      return { groupsByRunId: EMPTY_GROUPS, latestRunByGroup: EMPTY_STRING_MAP };
    }
    type Bucket = {
      runId: string;
      agentId: string;
      pluginKey: string;
      latestSlotId: string;
      latestSeq: number;
      latestRecordedAt: string;
      latestRecordedMs: number;
      availableSlots: ResolvedPluginSlot[];
    };
    const buckets = new Map<string, Bucket>();
    for (const embed of embeds) {
      const allowed = allowedSlotsForAgent(embed.agentId).filter(
        (slot) => slot.pluginKey === embed.pluginKey,
      );
      if (!allowed.some((slot) => slot.id === embed.slotId)) continue;
      const cardKey = `${embed.runId}:${embed.pluginKey}`;
      const recordedMs = Date.parse(embed.recordedAt) || 0;
      const existing = buckets.get(cardKey);
      if (!existing) {
        buckets.set(cardKey, {
          runId: embed.runId,
          agentId: embed.agentId,
          pluginKey: embed.pluginKey,
          latestSlotId: embed.slotId,
          latestSeq: embed.lastSeq,
          latestRecordedAt: embed.recordedAt,
          latestRecordedMs: recordedMs,
          availableSlots: allowed,
        });
      } else if (
        embed.lastSeq > existing.latestSeq
        || (embed.lastSeq === existing.latestSeq && recordedMs >= existing.latestRecordedMs)
      ) {
        existing.latestSlotId = embed.slotId;
        existing.latestSeq = embed.lastSeq;
        existing.latestRecordedAt = embed.recordedAt;
        existing.latestRecordedMs = recordedMs;
      }
    }

    const latestByGroup = new Map<string, { runId: string; recordedMs: number; seq: number }>();
    for (const bucket of buckets.values()) {
      const groupKey = `${bucket.agentId}:${bucket.pluginKey}`;
      const current = latestByGroup.get(groupKey);
      if (
        !current
        || bucket.latestRecordedMs > current.recordedMs
        || (bucket.latestRecordedMs === current.recordedMs && bucket.latestSeq >= current.seq)
      ) {
        latestByGroup.set(groupKey, {
          runId: bucket.runId,
          recordedMs: bucket.latestRecordedMs,
          seq: bucket.latestSeq,
        });
      }
    }

    const latestRunMap = new Map<string, string>();
    for (const [groupKey, entry] of latestByGroup.entries()) {
      latestRunMap.set(groupKey, entry.runId);
    }

    const byRun = new Map<string, PluginChatEmbedGroup[]>();
    for (const bucket of buckets.values()) {
      const groupKey = `${bucket.agentId}:${bucket.pluginKey}`;
      const group: PluginChatEmbedGroup = {
        groupKey,
        cardKey: `${bucket.runId}:${bucket.pluginKey}`,
        runId: bucket.runId,
        agentId: bucket.agentId,
        pluginKey: bucket.pluginKey,
        pluginDisplayName: bucket.availableSlots[0]?.pluginDisplayName ?? bucket.pluginKey,
        defaultSlotId: bucket.latestSlotId,
        availableSlots: bucket.availableSlots,
        isLatestForGroup: latestRunMap.get(groupKey) === bucket.runId,
        latestRecordedAt: bucket.latestRecordedAt,
      };
      const list = byRun.get(bucket.runId);
      if (list) list.push(group);
      else byRun.set(bucket.runId, [group]);
    }
    return { groupsByRunId: byRun, latestRunByGroup: latestRunMap };
  }, [slotsReady, embeds, allowedSlotsForAgent]);

  // If a newer turn arrives after the user manually focused an earlier card,
  // automatically hand live ownership forward to the newly arriving turn.
  const latestSignature = useMemo(
    () => [...latestRunByGroup.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("|"),
    [latestRunByGroup],
  );
  useEffect(() => {
    setSelectedRunByGroup((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      return {};
    });
  }, [latestSignature]);

  const dockedSidePanelByGroup = useMemo(() => {
    const parsed = parsePluginSidePanelId(activeSidePanelPluginId);
    if (!parsed) return EMPTY_STRING_MAP;
    const map = new Map<string, string>();
    map.set(`${parsed.agentId}:${parsed.pluginKey}`, activeSidePanelPluginId!);
    return map;
  }, [activeSidePanelPluginId]);

  const liveInlineRunByGroup = useMemo(() => {
    if (latestRunByGroup.size === 0) return EMPTY_STRING_MAP;
    const map = new Map<string, string>();
    for (const [groupKey, latestRunId] of latestRunByGroup.entries()) {
      if (dockedSidePanelByGroup.has(groupKey)) continue;
      map.set(groupKey, selectedRunByGroup[groupKey] ?? latestRunId);
    }
    return map;
  }, [latestRunByGroup, dockedSidePanelByGroup, selectedRunByGroup]);

  const selectSlot = useCallback((cardKey: string, slotId: string) => {
    setSelectedSlotByCard((prev) => (prev[cardKey] === slotId ? prev : { ...prev, [cardKey]: slotId }));
  }, []);

  const activateCard = useCallback(
    (groupKey: string, runId: string, cardKey: string, slotId?: string) => {
      const dockedId = dockedSidePanelByGroup.get(groupKey);
      if (dockedId) {
        onReturnToChatFromSidePanel?.(dockedId);
      }
      setSelectedRunByGroup((prev) => ({ ...prev, [groupKey]: runId }));
      setCollapsedCards((prev) => (prev[cardKey] ? { ...prev, [cardKey]: false } : prev));
      if (slotId) {
        setSelectedSlotByCard((prev) => (prev[cardKey] === slotId ? prev : { ...prev, [cardKey]: slotId }));
      }
    },
    [dockedSidePanelByGroup, onReturnToChatFromSidePanel],
  );

  const toggleCollapse = useCallback((cardKey: string) => {
    setCollapsedCards((prev) => ({ ...prev, [cardKey]: !prev[cardKey] }));
  }, []);

  const dockToSidePanel = useCallback(
    (agentId: string, slot: ResolvedPluginSlot) => {
      onDockToSidePanel?.(pluginSidePanelIdFor(slot.pluginKey, slot.id, agentId));
    },
    [onDockToSidePanel],
  );

  const value = useMemo<PluginChatEmbedContextValue>(
    () => ({
      issueId,
      companyId,
      projectId,
      groupsByRunId,
      liveInlineRunByGroup,
      dockedSidePanelByGroup,
      selectedSlotByCard,
      collapsedCards,
      selectSlot,
      activateCard,
      toggleCollapse,
      dockToSidePanel,
    }),
    [
      issueId,
      companyId,
      projectId,
      groupsByRunId,
      liveInlineRunByGroup,
      dockedSidePanelByGroup,
      selectedSlotByCard,
      collapsedCards,
      selectSlot,
      activateCard,
      toggleCollapse,
      dockToSidePanel,
    ],
  );

  return (
    <PluginChatEmbedContext.Provider value={value}>
      {children}
    </PluginChatEmbedContext.Provider>
  );
}

export function usePluginChatEmbeds() {
  return useContext(PluginChatEmbedContext);
}
