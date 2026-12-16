import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, Issue, IssuePluginChatEmbed } from "@paperclipai/shared";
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

interface AllowedSlotBucket {
  slots: ResolvedPluginSlot[];
  slotIds: Set<string>;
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
  canDockToSidePanel: (agentId: string, slot: ResolvedPluginSlot) => boolean;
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
  canDockToSidePanel: () => false,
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
  issueQueryRef,
  enabled = true,
  activeSidePanelPluginId = null,
  dockableSidePanelIds,
  onDockToSidePanel,
  onReturnToChatFromSidePanel,
  children,
}: {
  issue: Issue | null | undefined;
  issueQueryRef?: string | null;
  enabled?: boolean;
  activeSidePanelPluginId?: string | null;
  dockableSidePanelIds?: ReadonlySet<string>;
  onDockToSidePanel?: (panelId: string) => void;
  onReturnToChatFromSidePanel?: (panelId: string) => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const savedTask = enabled && Boolean(issue && !issue.id.startsWith("chat:"));
  const companyId = issue?.companyId ?? null;
  const issueId = savedTask ? issue!.id : null;
  const liveRunsQueryRef = savedTask ? (issueQueryRef || issue!.id) : "pending";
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

  const embedsQueryKey = useMemo(
    () => queryKeys.pluginChatEmbeds.list(issueId ?? "pending"),
    [issueId],
  );

  const connected = useTaskRunLiveUpdates({
    companyId: slotsReady ? companyId : null,
    issueId: issueId ?? undefined,
    issueQueryRef: liveRunsQueryRef,
    assigneeAgentId: issue?.assigneeAgentId,
  });

  const { data: liveRuns } = useQuery({
    queryKey: queryKeys.issues.liveRuns(liveRunsQueryRef),
    queryFn: () =>
      readFromIssueChatBootstrap(
        queryClient,
        queryKeys.issues.liveRuns(liveRunsQueryRef),
        liveRunsQueryRef,
        (item) => item.liveRuns,
        () => heartbeatsApi.liveRunsForIssue(liveRunsQueryRef),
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
  const streamEnabled = slotsReady && activeRunIds.length > 0;

  const stream = useTranscriptLiveStream(
    slotsReady ? activeRunIds : [],
    { companyId: companyId ?? undefined, enabled: streamEnabled },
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
      for (const slot of matched) {
        void queryClient.invalidateQueries({
          queryKey: ["plugin-chat-embed-availability", companyId, issueId, runId, agentId, slot.pluginKey, slot.id],
        });
      }
    },
  );

  // Fallback poll while runs are active and the live stream is unhealthy so cards
  // still appear during a WebSocket outage.
  const needsDisconnectedFallbackPoll = slotsReady && activeRunIds.length > 0 && (!connected || !stream.healthy);
  const coveredHealthyRunIdsRef = useRef<Set<string>>(new Set());
  const { data: embeds = [] } = useQuery({
    queryKey: embedsQueryKey,
    queryFn: ({ signal }) => {
      if (connected && streamEnabled && stream.healthy) {
        for (const id of activeRunIds) coveredHealthyRunIdsRef.current.add(id);
      }
      return pluginChatEmbedsApi.list(issueId!, { signal });
    },
    enabled: slotsReady,
    staleTime: 15_000,
    refetchInterval: needsDisconnectedFallbackPoll ? 5_000 : false,
    retry: (failures: number, error: Error) =>
      failures < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
    retryDelay: 1000,
  });

  // Recover missed embeds on stream reconnection (even if runs finished during an
  // outage) and whenever a previously running run completes, without self-invalidating
  // an idle initial mount read while still covering the active-run pre-subscription gap.
  const prevConnectedRef = useRef<boolean | null>(null);
  const wasEverConnectedRef = useRef(false);
  const prevStreamHealthyRef = useRef<boolean | null>(null);
  const wasEverStreamHealthyRef = useRef(false);
  const prevStreamEpochRef = useRef<number | null>(null);
  const prevActiveRunIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    coveredHealthyRunIdsRef.current = new Set();
    prevConnectedRef.current = null;
    wasEverConnectedRef.current = false;
    prevStreamHealthyRef.current = null;
    wasEverStreamHealthyRef.current = false;
    prevStreamEpochRef.current = null;
    prevActiveRunIdsRef.current = new Set();
  }, [issueId]);

  useEffect(() => {
    if (!slotsReady || !issueId) return;
    const prevConnected = prevConnectedRef.current;
    const hadConnectedBefore = wasEverConnectedRef.current;
    const prevHealthy = prevStreamHealthyRef.current;
    const hadStreamHealthyBefore = wasEverStreamHealthyRef.current;
    const prevEpoch = prevStreamEpochRef.current;
    const prevActive = prevActiveRunIdsRef.current;

    const currentActive = new Set(activeRunIds);
    let anyRunCompleted = false;
    for (const id of prevActive) {
      if (!currentActive.has(id)) {
        anyRunCompleted = true;
        coveredHealthyRunIdsRef.current.delete(id);
      }
    }
    if (!connected || (streamEnabled && !stream.healthy)) {
      coveredHealthyRunIdsRef.current.clear();
    }
    const genuineOutageReconnect =
      (hadConnectedBefore && prevConnected === false && connected)
      || (streamEnabled && hadStreamHealthyBefore && prevHealthy === false && stream.healthy)
      || (streamEnabled && prevEpoch !== null && prevEpoch !== stream.epoch && stream.healthy);
    if (genuineOutageReconnect) {
      coveredHealthyRunIdsRef.current.clear();
    }
    const activeStreamUncovered =
      streamEnabled
      && stream.healthy
      && activeRunIds.some((id) => !coveredHealthyRunIdsRef.current.has(id));
    const initialIdleSocketSettled =
      !streamEnabled && !hadConnectedBefore && prevConnected === false && connected;

    prevConnectedRef.current = connected;
    if (connected) wasEverConnectedRef.current = true;
    if (streamEnabled) {
      prevStreamHealthyRef.current = stream.healthy;
      prevStreamEpochRef.current = stream.epoch;
      if (stream.healthy) wasEverStreamHealthyRef.current = true;
    } else {
      prevStreamHealthyRef.current = null;
      prevStreamEpochRef.current = null;
      wasEverStreamHealthyRef.current = false;
    }
    prevActiveRunIdsRef.current = currentActive;

    if (!genuineOutageReconnect && !anyRunCompleted && !activeStreamUncovered) {
      if (!initialIdleSocketSettled) return;
      const embedsState = queryClient.getQueryState(embedsQueryKey);
      const initialFetchFreshOrInFlight =
        embedsState?.fetchStatus === "fetching"
        || (embedsState?.data !== undefined && Date.now() - embedsState.dataUpdatedAt < 10_000);
      if (initialFetchFreshOrInFlight) return;
    }
    let current = true;
    createLiveQueryRecovery(queryClient, () => current, {
      queryKey: embedsQueryKey,
      exact: true,
    })();
    return () => {
      current = false;
    };
  }, [slotsReady, issueId, connected, activeRunIdKey, streamEnabled, stream.healthy, stream.epoch, queryClient, embedsQueryKey]);

  // Resolve environment drivers per distinct agent present in embeds so slot
  // filtering honors `agentEnvironmentDriver` without O(embeds * agents * envs)
  // rescans, unstable `useQueries` array dependencies, or redundant GET /agents/:id
  // fetches for agents already present in the cached company roster.
  const needsDriverCheck = useMemo(
    () => embedSlots.some((slot) => Boolean(slot.agentEnvironmentDriver)),
    [embedSlots],
  );
  const uniqueAgentIds = useMemo(
    () => (needsDriverCheck ? [...new Set(embeds.map((item) => item.agentId))].sort() : []),
    [needsDriverCheck, embeds],
  );
  const rosterQuery = useQuery<Agent[]>({
    queryKey: queryKeys.agents.list(companyId ?? "pending"),
    queryFn: () => agentsApi.list(companyId!),
    enabled: false,
  });
  const rosterData = queryViewKind(rosterQuery) !== "error" ? rosterQuery.data : undefined;
  const rosterAgentsById = useMemo(() => {
    const map = new Map<string, Agent>();
    if (!companyId || !Array.isArray(rosterData)) return map;
    for (const agent of rosterData) {
      if (agent.companyId === companyId) map.set(agent.id, agent);
    }
    return map;
  }, [companyId, rosterData]);
  const rosterInFlight = rosterQuery.fetchStatus === "fetching";
  const agentQueries = useQueries({
    queries: uniqueAgentIds.map((agentId) => {
      const detailKey = [...queryKeys.agents.detail(agentId), companyId] as const;
      const detailState = queryClient.getQueryState<Agent>(detailKey);
      const hasUsableCachedDetail = Boolean(
        detailState && detailState.data !== undefined && !detailState.isInvalidated,
      );
      return {
        queryKey: detailKey,
        queryFn: () => agentsApi.get(agentId, companyId!),
        enabled: Boolean(
          slotsReady
          && companyId
          && agentId
          && !rosterAgentsById.has(agentId)
          && (hasUsableCachedDetail || !rosterInFlight),
        ),
        staleTime: 60_000,
      };
    }),
  });
  let anyAgentInherits = false;
  const agentEnvEntries: string[] = [];
  if (needsDriverCheck) {
    for (let index = 0; index < uniqueAgentIds.length; index += 1) {
      const agentId = uniqueAgentIds[index]!;
      const query = agentQueries[index];
      const detailKey = [...queryKeys.agents.detail(agentId), companyId] as const;
      const detailState = queryClient.getQueryState<Agent>(detailKey);
      const detailAgent =
        query && queryViewKind(query) !== "error" && query.data?.companyId === companyId
          ? query.data
          : undefined;
      const rosterAgent = rosterAgentsById.get(agentId);
      const preferDetail = Boolean(
        detailAgent
        && (!rosterAgent || (!detailState?.isInvalidated && (query?.dataUpdatedAt ?? 0) > rosterQuery.dataUpdatedAt)),
      );
      const resolvedAgent = preferDetail ? detailAgent : (rosterAgent ?? detailAgent);
      if (!resolvedAgent) {
        agentEnvEntries.push(`${agentId}\t?`);
      } else if (resolvedAgent.defaultEnvironmentId == null) {
        anyAgentInherits = true;
        agentEnvEntries.push(`${agentId}\t__inherit__`);
      } else {
        agentEnvEntries.push(`${agentId}\t${resolvedAgent.defaultEnvironmentId}`);
      }
    }
  }
  const agentEnvEntriesKey = agentEnvEntries.join("\n");

  const instanceSettings = useQuery({
    queryKey: queryKeys.instance.settings,
    queryFn: () => instanceSettingsApi.get(),
    enabled: Boolean(slotsReady && anyAgentInherits),
  });
  const instanceDefaultEnvironmentId =
    queryViewKind(instanceSettings) !== "error"
      ? (instanceSettings.data?.defaultEnvironmentId ?? null)
      : null;

  const environmentsQuery = useQuery({
    queryKey: queryKeys.environments.list(companyId ?? "pending"),
    queryFn: () => environmentsApi.list(companyId!),
    enabled: Boolean(slotsReady && companyId && uniqueAgentIds.length > 0),
  });
  const environmentsData =
    queryViewKind(environmentsQuery) !== "error" ? environmentsQuery.data : undefined;

  const environmentsById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof environmentsData>[number]>();
    for (const environment of environmentsData ?? []) {
      map.set(environment.id, environment);
    }
    return map;
  }, [environmentsData]);

  const slotsByPluginKey = useMemo(() => {
    const map = new Map<string, AllowedSlotBucket>();
    for (const slot of embedSlots) {
      let bucket = map.get(slot.pluginKey);
      if (!bucket) {
        bucket = { slots: [], slotIds: new Set<string>() };
        map.set(slot.pluginKey, bucket);
      }
      bucket.slots.push(slot);
      bucket.slotIds.add(slot.id);
    }
    return map;
  }, [embedSlots]);

  const allowedByAgentAndPlugin = useMemo(() => {
    const map = new Map<string, AllowedSlotBucket>();
    if (!needsDriverCheck || !agentEnvEntriesKey) return map;
    for (const entry of agentEnvEntriesKey.split("\n")) {
      const separator = entry.indexOf("\t");
      if (separator <= 0) continue;
      const agentId = entry.slice(0, separator);
      const rawEnv = entry.slice(separator + 1);
      const environmentId =
        rawEnv === "?"
          ? null
          : rawEnv === "__inherit__"
            ? instanceDefaultEnvironmentId
            : rawEnv;
      const environment = environmentId ? environmentsById.get(environmentId) : undefined;
      for (const slot of embedSlots) {
        const permitted =
          !slot.agentEnvironmentDriver
          || (environment?.driver === "plugin"
            && environment.pluginDriver?.pluginKey === slot.pluginKey
            && environment.pluginDriver?.driverKey === slot.agentEnvironmentDriver);
        if (!permitted) continue;
        const key = `${agentId}:${slot.pluginKey}`;
        let bucket = map.get(key);
        if (!bucket) {
          bucket = { slots: [], slotIds: new Set<string>() };
          map.set(key, bucket);
        }
        bucket.slots.push(slot);
        bucket.slotIds.add(slot.id);
      }
    }
    return map;
  }, [needsDriverCheck, agentEnvEntriesKey, instanceDefaultEnvironmentId, environmentsById, embedSlots]);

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
      const allowed = needsDriverCheck
        ? allowedByAgentAndPlugin.get(`${embed.agentId}:${embed.pluginKey}`)
        : slotsByPluginKey.get(embed.pluginKey);
      if (!allowed || !allowed.slotIds.has(embed.slotId)) continue;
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
          availableSlots: allowed.slots,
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
  }, [slotsReady, embeds, needsDriverCheck, slotsByPluginKey, allowedByAgentAndPlugin]);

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

  const canDockToSidePanel = useCallback(
    (agentId: string, slot: ResolvedPluginSlot) => {
      if (!slot.taskSidePanel || !onDockToSidePanel) return false;
      if (!dockableSidePanelIds) return true;
      return dockableSidePanelIds.has(pluginSidePanelIdFor(slot.pluginKey, slot.id, agentId));
    },
    [dockableSidePanelIds, onDockToSidePanel],
  );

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
      canDockToSidePanel,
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
      canDockToSidePanel,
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
