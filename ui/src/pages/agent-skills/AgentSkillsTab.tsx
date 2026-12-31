import { ToolbarSearch } from "@/components/ToolbarSearch";
import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, ChevronDown, Loader2, Search, Store, X } from "lucide-react";
import { isAwsAgentCoreRuntimeAgentConfig, type Agent, type AgentDesiredSkillEntry } from "@paperclipai/shared";
import { agentsApi } from "../../api/agents";
import { describeError, errorCodes } from "../../api/errors";
import { experimentalSettingsQueryOptions } from "../records/records-queries";
import { queryKeys } from "../../lib/queryKeys";
import { usePageContentReady } from "../../hooks/usePageContentReady";
import { resolveSkillsTabPageContentReady } from "../agent-detail/agent-detail-readiness";
import { resolveSkillSummaryText } from "../../lib/company-skill-summary";
import { adapterLabels } from "../../components/agent-config-primitives";
import { cn } from "../../lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { PageSkeleton } from "../../components/PageSkeleton";
import { InlineBanner } from "../../components/InlineBanner";
import { QueryErrorState, useQueryView } from "../../components/QueryView";
import {
  applyAgentSkillSnapshot,
  isReadOnlyUnmanagedSkillEntry,
  sameSkillSelection,
  shouldScheduleSkillAutosave,
} from "../../lib/agent-skills-state";
import { AgentSkillRow, type AgentSkillRowData } from "./AgentSkillRow";
import { AwsAgentCoreSkillsNotice } from "@/components/aws-agentcore/AwsAgentCoreSkillsNotice";
import { FoundrySkillsNotice } from "@/components/foundry/FoundrySkillsNotice";
import { filterAgentSkills } from "./agent-skill-filter";
import { buildAgentSkillSourceMeta } from "./agent-skill-source";
import { AgentSkillReleasePicker, releaseShortLabel } from "./AgentSkillReleasePicker";
import {
  agentCompanySkillsListQueryOptions,
  agentCompanySkillsSearchQueryOptions,
  agentOverviewSkillsSnapshotQueryOptions,
  agentSkillVersionsQueryOptions,
} from "../agent-detail/overview-queries";

const MATERIALIZATION_NOTE =
  "Enabled skills are materialized into the stable Paperclip-managed prompt bundle on the agent's next run.";

export const RECOMMENDED_MAX_PINNED_SKILLS = 10;

export function supportsOnDemandSkillDiscovery(
  agent: Pick<Agent, "adapterType" | "adapterConfig">,
): boolean {
  if (agent.adapterType !== "paperclip_runner") return false;
  if (isAwsAgentCoreRuntimeAgentConfig(agent.adapterConfig)) return false;
  const provider =
    typeof agent.adapterConfig?.provider === "string"
      ? agent.adapterConfig.provider.trim().toLowerCase()
      : null;
  return provider !== "muse" && provider !== "azure_foundry";
}

/** Company skill key of the Paperclip core skill that carries beta releases. */
const PAPERCLIP_CORE_SKILL_KEY = "paperclipai/paperclip/paperclip";

/** Build the desired-skill sync payload, carrying any active version pins. */
export function toDesiredSkillPayload(
  keys: string[],
  pins: Record<string, string>,
  versionPinsEnabled = true,
): Array<string | AgentDesiredSkillEntry> {
  return keys.map((key) => (
    versionPinsEnabled && pins[key] ? { key, versionId: pins[key]! } : key
  ));
}

/** Extract the skill key from either payload shape (string or entry). */
function desiredSkillKey(entry: string | AgentDesiredSkillEntry): string {
  return typeof entry === "string" ? entry : entry.key;
}

/** Reduce desired entries to a key → versionId map for non-default pins only. */
function pinsFromEntries(entries: AgentDesiredSkillEntry[] | undefined): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const entry of entries ?? []) {
    if (entry.versionId) pins[entry.key] = entry.versionId;
  }
  return pins;
}

export function AgentSkillsTab({ agent, companyId }: { agent: Agent; companyId?: string }) {
  const queryClient = useQueryClient();
  const [skillDraft, setSkillDraft] = useState<string[]>([]);
  const [lastSavedSkills, setLastSavedSkills] = useState<string[]>([]);
  // key → pinned versionId; absence means the live default (no pin).
  const [versionPins, setVersionPins] = useState<Record<string, string>>({});
  const versionPinsRef = useRef<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const trimmedSearch = search.trim();
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    if (!trimmedSearch) {
      setDebouncedSearch("");
      return;
    }
    const timeout = window.setTimeout(() => setDebouncedSearch(trimmedSearch), 150);
    return () => window.clearTimeout(timeout);
  }, [trimmedSearch]);
  const [detectedOpen, setDetectedOpen] = useState(false);
  const lastSavedSkillsRef = useRef<string[]>([]);
  const hasHydratedSkillSnapshotRef = useRef(false);
  const skipNextSkillAutosaveRef = useRef(true);
  // The exact draft of a save that failed, so we don't re-fire the identical
  // payload on every `isPending` flip (that was an infinite 422 retry storm).
  const failedSkillDraftRef = useRef<string[] | null>(null);

  const isAzureFoundryAgent =
    agent.adapterType === "paperclip_runner" &&
    typeof agent.adapterConfig?.provider === "string" &&
    agent.adapterConfig.provider.trim().toLowerCase() === "azure_foundry";
  const isAwsAgentCoreRuntimeAgent =
    agent.adapterType === "paperclip_runner" &&
    isAwsAgentCoreRuntimeAgentConfig(agent.adapterConfig);
  const isExternalManagedContainerAgent =
    isAzureFoundryAgent || isAwsAgentCoreRuntimeAgent;

  const skillSnapshotQuery = useQuery(
    agentOverviewSkillsSnapshotQueryOptions({
      companyId,
      agentId: agent.id,
      enabled: Boolean(companyId) && !isExternalManagedContainerAgent,
    }),
  );
  const { data: skillSnapshot } = skillSnapshotQuery;
  const skillSnapshotView = useQueryView(skillSnapshotQuery);

  const companySkillsQuery = useQuery(
    agentCompanySkillsListQueryOptions({
      companyId,
    }),
  );
  const { data: companySkills } = companySkillsQuery;
  const companySkillsView = useQueryView(companySkillsQuery);

  const isLoading = Boolean(companyId) && (
    skillSnapshotView.kind === "loading"
    || skillSnapshotView.kind === "reconnecting"
    || companySkillsView.kind === "loading"
    || companySkillsView.kind === "reconnecting"
  );

  usePageContentReady(
    isExternalManagedContainerAgent
      ? true
      : resolveSkillsTabPageContentReady({
          hasCompanyId: Boolean(companyId),
          snapshotViewKind: skillSnapshotView.kind,
          companySkillsViewKind: companySkillsView.kind,
        }),
  );

  const serverSearchQuery = useQuery(
    agentCompanySkillsSearchQueryOptions({
      companyId,
      query: debouncedSearch,
    }),
  );
  const serverSearchView = useQueryView(serverSearchQuery);

  const serverMatchedSkillKeys = useMemo(
    () => new Set((serverSearchQuery.data ?? []).map((skill) => skill.key)),
    [serverSearchQuery.data],
  );

  const { data: experimentalSettings } = useQuery(experimentalSettingsQueryOptions());
  const betaSkillsEnabled = experimentalSettings?.enableBetaSkills === true;

  const paperclipCoreSkill = useMemo(
    () => (companySkills ?? []).find((skill) => skill.key === PAPERCLIP_CORE_SKILL_KEY) ?? null,
    [companySkills],
  );

  const { data: paperclipVersions } = useQuery(
    agentSkillVersionsQueryOptions({
      companyId,
      skillId: paperclipCoreSkill?.id,
      enabled: Boolean(betaSkillsEnabled),
    }),
  );
  const paperclipReleases = useMemo(
    () => (paperclipVersions ?? []).filter((version) => version.releaseId != null),
    [paperclipVersions],
  );

  const syncSkills = useMutation({
    mutationFn: (desiredSkills: Array<string | AgentDesiredSkillEntry>) =>
      agentsApi.syncSkills(agent.id, desiredSkills, "replace", companyId),
    onSuccess: async (snapshot) => {
      queryClient.setQueryData(queryKeys.agents.skills(agent.id), snapshot);
      lastSavedSkillsRef.current = snapshot.desiredSkills;
      setLastSavedSkills(snapshot.desiredSkills);
      const nextPins = pinsFromEntries(snapshot.desiredSkillEntries);
      versionPinsRef.current = nextPins;
      setVersionPins(nextPins);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) }),
      ]);
    },
    onError: (_error, attemptedDesiredSkills) => {
      // Remember the (keyed) payload that failed so the autosave effect stops
      // retrying it until the user edits the draft again.
      failedSkillDraftRef.current = attemptedDesiredSkills.map(desiredSkillKey);
    },
  });

  useEffect(() => {
    setSkillDraft([]);
    setLastSavedSkills([]);
    lastSavedSkillsRef.current = [];
    setVersionPins({});
    versionPinsRef.current = {};
    hasHydratedSkillSnapshotRef.current = false;
    skipNextSkillAutosaveRef.current = true;
    failedSkillDraftRef.current = null;
  }, [agent.id]);

  // Hydrate version pins from the persisted snapshot. Skipped while a save is in
  // flight so an optimistic pin selection isn't reverted by stale query data.
  useEffect(() => {
    if (!skillSnapshot || syncSkills.isPending) return;
    const nextPins = pinsFromEntries(skillSnapshot.desiredSkillEntries);
    versionPinsRef.current = nextPins;
    setVersionPins(nextPins);
  }, [skillSnapshot, syncSkills.isPending]);

  useEffect(() => {
    if (!skillSnapshot) return;
    const nextState = applyAgentSkillSnapshot(
      {
        draft: skillDraft,
        lastSaved: lastSavedSkillsRef.current,
        hasHydratedSnapshot: hasHydratedSkillSnapshotRef.current,
      },
      skillSnapshot.desiredSkills,
    );
    skipNextSkillAutosaveRef.current = nextState.shouldSkipAutosave;
    hasHydratedSkillSnapshotRef.current = nextState.hasHydratedSnapshot;
    setSkillDraft(nextState.draft);
    lastSavedSkillsRef.current = nextState.lastSaved;
    setLastSavedSkills(nextState.lastSaved);
  }, [skillDraft, skillSnapshot]);

  useEffect(() => {
    if (!skillSnapshot) return;
    if (skipNextSkillAutosaveRef.current) {
      skipNextSkillAutosaveRef.current = false;
      return;
    }
    if (syncSkills.isPending) return;
    if (
      !shouldScheduleSkillAutosave({
        draft: skillDraft,
        lastSaved: lastSavedSkillsRef.current,
        failedDraft: failedSkillDraftRef.current,
      })
    ) {
      return;
    }

    const timeout = window.setTimeout(() => {
      if (
        shouldScheduleSkillAutosave({
          draft: skillDraft,
          lastSaved: lastSavedSkillsRef.current,
          failedDraft: failedSkillDraftRef.current,
        })
      ) {
        syncSkills.mutate(toDesiredSkillPayload(
          skillDraft,
          versionPinsRef.current,
          betaSkillsEnabled,
        ));
      }
    }, 250);

    return () => window.clearTimeout(timeout);
  }, [
    betaSkillsEnabled,
    skillDraft,
    skillSnapshot,
    syncSkills.isPending,
    syncSkills.isError,
    syncSkills.mutate,
  ]);

  const companySkillByKey = useMemo(
    () => new Map((companySkills ?? []).map((skill) => [skill.key, skill])),
    [companySkills],
  );
  const companySkillKeys = useMemo(
    () => new Set((companySkills ?? []).map((skill) => skill.key)),
    [companySkills],
  );
  const adapterEntryByKey = useMemo(
    () => new Map((skillSnapshot?.entries ?? []).map((entry) => [entry.key, entry])),
    [skillSnapshot],
  );

  const unsupported = skillSnapshot?.mode === "unsupported";
  const supportsOnDemandLibrary = supportsOnDemandSkillDiscovery(agent);

  // Library skills → row models (the store's visual language, tuned for rows).
  const libraryRows = useMemo<AgentSkillRowData[]>(
    () =>
      (companySkills ?? []).filter((skill) => !(skillSnapshot?.entries ?? []).some((entry) => entry.key === skill.key && entry.readOnly)).map((skill) => ({
        key: skill.key,
        name: skill.name,
        icon: {
          key: skill.key,
          name: skill.name,
          slug: skill.slug,
          iconUrl: skill.iconUrl,
          color: skill.color,
        },
        summary: resolveSkillSummaryText(skill, { fallbackKey: true }),
        chip: skill.categories[0] ?? null,
        sourceMeta: buildAgentSkillSourceMeta(skill),
        linkTo: `/skills/${skill.id}`,
        // search haystack (mirrors the store's discoveryMatchesSearch fields)
        slug: skill.slug,
        author: skill.authorName ?? skill.sourceLabel,
        tagline: skill.tagline,
        description: skill.description,
        categories: skill.categories,
      })),
    [companySkills, skillSnapshot],
  );

  // Adapter-detected, user-installed / unmanaged skills → read-only rows.
  const detectedRows = useMemo<AgentSkillRowData[]>(
    () =>
      (skillSnapshot?.entries ?? [])
        .filter((entry) => (entry.readOnly && entry.desired) || isReadOnlyUnmanagedSkillEntry(entry, companySkillKeys))
        .map((entry) => ({
          key: entry.key,
          name: entry.runtimeName ?? entry.key,
          icon: { key: entry.key, name: entry.runtimeName ?? entry.key, slug: null, iconUrl: null, color: null },
          summary: entry.detail ?? null,
          chip: null,
          linkTo: null,
          originLabel: entry.originLabel ?? null,
          locationLabel: entry.locationLabel ?? null,
        })),
    [companySkillKeys, skillSnapshot],
  );

  const enabledRows = useMemo(
    () => libraryRows.filter((row) => skillDraft.includes(row.key)),
    [libraryRows, skillDraft],
  );
  const availableRows = useMemo(
    () => libraryRows.filter((row) => !skillDraft.includes(row.key)),
    [libraryRows, skillDraft],
  );

  // Desired keys that no longer exist in the library → actionable warnings.
  const staleDesiredKeys = useMemo(
    () => skillDraft.filter((key) => !companySkillByKey.has(key)),
    [companySkillByKey, skillDraft],
  );

  const filteredEnabled = useMemo(() => {
    const localMatches = filterAgentSkills(enabledRows, search);
    if (!debouncedSearch || serverMatchedSkillKeys.size === 0) return localMatches;
    const seen = new Set(localMatches.map((row) => row.key));
    return [
      ...localMatches,
      ...enabledRows.filter((row) => !seen.has(row.key) && serverMatchedSkillKeys.has(row.key)),
    ];
  }, [debouncedSearch, enabledRows, search, serverMatchedSkillKeys]);
  const filteredAvailable = useMemo(() => {
    const localMatches = filterAgentSkills(availableRows, search);
    if (!debouncedSearch || serverMatchedSkillKeys.size === 0) return localMatches;
    const seen = new Set(localMatches.map((row) => row.key));
    return [
      ...localMatches,
      ...availableRows.filter((row) => !seen.has(row.key) && serverMatchedSkillKeys.has(row.key)),
    ];
  }, [availableRows, debouncedSearch, search, serverMatchedSkillKeys]);
  const filteredDetected = useMemo(() => filterAgentSkills(detectedRows, search), [detectedRows, search]);

  const applicationLabel = useMemo(() => {
    switch (skillSnapshot?.mode) {
      case "persistent":
        return "Kept in workspace";
      case "ephemeral":
        return "Applied on next run";
      case "unsupported":
        return "Tracked only";
      default:
        return null;
    }
  }, [skillSnapshot?.mode]);

  const unsupportedMessage = useMemo(() => {
    if (!unsupported) return null;
    if (
      agent.adapterType === "acpx_local" &&
      typeof agent.adapterConfig.agent === "string" &&
      agent.adapterConfig.agent === "custom"
    ) {
      return "Paperclip cannot manage skills for custom ACP commands yet.";
    }
    if (agent.adapterType === "openclaw_gateway") {
      return "Paperclip cannot manage OpenClaw skills here. Visit your OpenClaw instance to manage this agent's skills.";
    }
    return "Paperclip cannot manage skills for this adapter yet. Manage them in the adapter directly.";
  }, [agent.adapterConfig.agent, agent.adapterType, unsupported]);

  const hasUnsavedChanges = !sameSkillSelection(skillDraft, lastSavedSkills);

  const toggleSkill = (key: string, next: boolean) => {
    setSkillDraft((current) =>
      next
        ? Array.from(new Set([...current, key]))
        : current.filter((value) => value !== key),
    );
  };

  const handleUnpinAllToLibrary = () => {
    const enabledKeys = new Set(enabledRows.map((row) => row.key));
    setSkillDraft((current) => current.filter((value) => !enabledKeys.has(value)));
  };

  // Explicit release selection saves immediately (no autosave debounce), carrying
  // the current draft so an in-flight toggle isn't dropped.
  const handleReleaseChange = (key: string, versionId: string | null) => {
    const nextPins = { ...versionPinsRef.current };
    if (versionId) nextPins[key] = versionId;
    else delete nextPins[key];
    versionPinsRef.current = nextPins;
    setVersionPins(nextPins);
    syncSkills.mutate(toDesiredSkillPayload(skillDraft, nextPins));
  };

  // The release picker only applies to the enabled paperclip core skill while the
  // beta-skills flag is on and seeded releases exist.
  const releasePickerActive = betaSkillsEnabled && paperclipReleases.length > 0;

  const renderRow = (row: AgentSkillRowData, variant: "enabled" | "available") => {
    // Historical assignments stay interactive so the user can remove them.
    // The server rejects new assignments and omits stale ones from native
    // runtime context, so disabling an enabled row would only trap stale data.
    const legacyPaperclipBlocked = agent.adapterType === "paperclip_runner"
      && variant === "available"
      && row.key === PAPERCLIP_CORE_SKILL_KEY;
    const rowDisabled = unsupported || legacyPaperclipBlocked;
    const rowDisabledReason = legacyPaperclipBlocked
      ? "Paperclip Runner uses native semantic coordination and cannot attach the legacy Paperclip operational skill."
      : unsupportedMessage;
    const showReleasePicker =
      releasePickerActive && variant === "enabled" && row.key === PAPERCLIP_CORE_SKILL_KEY;
    const pinnedVersionId = versionPins[row.key] ?? null;
    const pinnedRelease = pinnedVersionId
      ? paperclipReleases.find((release) => release.id === pinnedVersionId) ?? null
      : null;

    return (
      <AgentSkillRow
        key={row.key}
        variant={variant}
        data={row}
        checked={variant === "enabled"}
        disabled={rowDisabled}
        disabledReason={rowDisabledReason}
        onCheckedChange={(next) => toggleSkill(row.key, next)}
        badge={
          showReleasePicker && pinnedRelease ? (
            <Badge variant="secondary" className="text-(length:--text-nano)">
              Beta · {releaseShortLabel(pinnedRelease)}
            </Badge>
          ) : undefined
        }
        accessory={
          showReleasePicker ? (
            <AgentSkillReleasePicker
              releases={paperclipReleases}
              value={pinnedVersionId}
              disabled={rowDisabled || syncSkills.isPending}
              onChange={(versionId) => handleReleaseChange(row.key, versionId)}
            />
          ) : undefined
        }
      />
    );
  };

  const libraryEmpty = libraryRows.length === 0;
  const syncLimitExceeded =
    Boolean(syncSkills.error) && errorCodes(syncSkills.error).includes("agent_skill_limit_exceeded");

  if (isAzureFoundryAgent) {
    return (
      <FoundrySkillsNotice
        foundryAgentName={
          typeof agent.adapterConfig?.foundryAgentName === "string" &&
          agent.adapterConfig.foundryAgentName.trim()
            ? agent.adapterConfig.foundryAgentName.trim()
            : agent.name
        }
        foundryPortalUrl={
          typeof agent.adapterConfig?.foundryPortalUrl === "string"
            ? agent.adapterConfig.foundryPortalUrl
            : null
        }
        foundryProtocol={
          agent.adapterConfig?.foundryProtocol === "a2a" ? "a2a" : "responses"
        }
      />
    );
  }

  if (isAwsAgentCoreRuntimeAgent) {
    return (
      <AwsAgentCoreSkillsNotice
        agentCoreAgentName={
          typeof agent.adapterConfig?.agentCoreAgentName === "string" &&
          agent.adapterConfig.agentCoreAgentName.trim()
            ? agent.adapterConfig.agentCoreAgentName.trim()
            : agent.name
        }
        runtimeArn={
          typeof agent.adapterConfig?.runtimeArn === "string"
            ? agent.adapterConfig.runtimeArn
            : null
        }
        agentCoreConsoleUrl={
          typeof agent.adapterConfig?.agentCoreConsoleUrl === "string"
            ? agent.adapterConfig.agentCoreConsoleUrl
            : null
        }
        agentCoreProtocol={
          agent.adapterConfig?.agentCoreProtocol === "a2a"
            ? "a2a"
            : "invocations"
        }
      />
    );
  }

  return (
    <div className="max-w-4xl space-y-4">
      {/* Header */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-foreground">
            {supportsOnDemandLibrary
              ? `${enabledRows.length} pinned · ${libraryRows.length} in library`
              : `${enabledRows.length} of ${libraryRows.length} enabled`}
          </span>
          {applicationLabel ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex cursor-default items-center rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground">
                  {applicationLabel}
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="max-w-xs">
                {unsupported ? unsupportedMessage : MATERIALIZATION_NOTE}
              </TooltipContent>
            </Tooltip>
          ) : null}
          <SaveStatusChip
            pending={syncSkills.isPending}
            unsaved={hasUnsavedChanges}
            error={syncSkills.isError && hasUnsavedChanges} // query-error-ok: syncSkills is a save mutation result, not a query read
          />
          <div data-canonical-toolbar="agent-skills" role="toolbar" aria-label="Agent skills controls" className="ml-auto flex w-full flex-col items-stretch gap-2 sm:w-auto sm:flex-row sm:items-center">
            {uiRefresh ? (
              <ToolbarSearch query={search} onQueryChange={setSearch} label="Search skills" placeholder="Search skills" />
            ) : (
              <div className="relative w-full sm:w-auto">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search skills"
                  className="h-8 w-full pl-8 sm:w-56"
                  aria-label="Search skills"
                />
              </div>
            )}
            <Button asChild variant="outline" size="sm" className="shrink-0">
              <Link to="/skills" className="no-underline">
                <Store className="h-3.5 w-3.5" />
                Browse skills store
              </Link>
            </Button>
          </div>
        </div>

        {debouncedSearch && trimmedSearch === debouncedSearch && serverSearchView.kind === "error" ? (
          <QueryErrorState
            size="inline"
            error={serverSearchQuery.error}
            action="search full skill descriptions"
            onRetry={serverSearchView.retry}
            retrying={serverSearchView.isFetching}
          />
        ) : null}

        {syncSkills.isError ? ( // query-error-ok: syncSkills is a save mutation result; copy rendered from the mutation error below
          syncLimitExceeded ? (
            <InlineBanner tone="danger" compact title="Skill limit exceeded">
              {describeError(syncSkills.error).body}
            </InlineBanner>
          ) : (
            <p className="text-xs text-destructive">
              {describeError(syncSkills.error).body}
            </p>
          )
        ) : null}
      </div>

      {/* Over-budget soft warning when >10 skills are pinned/enabled */}
      {enabledRows.length > RECOMMENDED_MAX_PINNED_SKILLS ? (
        <InlineBanner
          tone="warning"
          compact
          title={
            supportsOnDemandLibrary
              ? `${enabledRows.length} skills pinned (recommended ≤ ${RECOMMENDED_MAX_PINNED_SKILLS})`
              : `${enabledRows.length} skills enabled (recommended ≤ ${RECOMMENDED_MAX_PINNED_SKILLS})`
          }
          actions={
            !unsupported && supportsOnDemandLibrary ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleUnpinAllToLibrary}
                disabled={syncSkills.isPending}
              >
                Unpin all to library
              </Button>
            ) : undefined
          }
        >
          {supportsOnDemandLibrary
            ? "Pinning many always-on skills slows startup and crowds the prompt. Unpinned library skills remain discoverable on demand via search_skills."
            : "Enabling many skills at once slows startup and can crowd or truncate the agent's prompt."}
        </InlineBanner>
      ) : null}

      {/* Unsupported adapter banner */}
      {unsupportedMessage ? (
        <div className="rounded-lg border border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
          {unsupportedMessage}
        </div>
      ) : null}

      {/* Stale desired-skill warnings — one compact, removable row per key */}
      {staleDesiredKeys.length > 0 ? (
        <div className={`overflow-hidden rounded-lg border ${uiStyle("border-amber-300/60 dark:border-amber-500/30", "border-warning/30")}`}>
          {staleDesiredKeys.map((key) => (
            <div
              key={key}
              className={`flex items-center justify-between gap-3 border-b ${uiStyle("border-amber-300/40 bg-amber-50/60 px-3 py-2 text-xs text-amber-800 last:border-b-0 dark:border-amber-500/20 dark:bg-amber-950/20 dark:text-amber-200", "border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning last:border-b-0")}`}
            >
              <span className="min-w-0 truncate">
                <span className="font-medium">{key}</span> is enabled but missing from the organization library.
              </span>
              <button
                type="button"
                onClick={() => toggleSkill(key, false)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-md border ${uiStyle("border-amber-400/50 px-2 py-0.5 font-medium transition-colors hover:bg-amber-100/60 dark:hover:bg-amber-900/30", "border-warning/30 px-2 py-0.5 font-medium transition-colors hover:bg-warning/15")}`}
              >
                <X className="h-3 w-3" />
                Remove
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {isLoading ? (
        <PageSkeleton variant="list" />
      ) : skillSnapshotView.kind === "error" ? (
        <QueryErrorState
          size="inline"
          error={skillSnapshotQuery.error}
          action="load agent skills"
          onRetry={skillSnapshotView.retry}
          retrying={skillSnapshotView.isFetching}
        />
      ) : companySkillsView.kind === "error" ? (
        <QueryErrorState
          size="inline"
          error={companySkillsQuery.error}
          action="load organization skills"
          onRetry={companySkillsView.retry}
          retrying={companySkillsView.isFetching}
        />
      ) : libraryEmpty && detectedRows.length === 0 ? (
        <EmptyLibraryCard />
      ) : (
        <div className="space-y-4">
          <SkillSection
            title={supportsOnDemandLibrary ? "Pinned (always-on)" : "Enabled on this agent"}
            description={
              supportsOnDemandLibrary
                ? "Loaded into every run's prompt. Keep this small (≤10) for fast startup and sharp context."
                : undefined
            }
            count={filteredEnabled.length}
          >
            {filteredEnabled.length > 0 ? (
              filteredEnabled.map((row) => renderRow(row, "enabled"))
            ) : (
              <SectionEmpty>
                {search
                  ? supportsOnDemandLibrary
                    ? "No pinned skills match your search."
                    : "No enabled skills match your search."
                  : supportsOnDemandLibrary
                    ? "No skills pinned yet. This agent can still discover library skills on demand."
                    : "No skills enabled on this agent yet."}
              </SectionEmpty>
            )}
          </SkillSection>

          <SkillSection
            title={supportsOnDemandLibrary ? "Library (on-demand)" : "Available from the library"}
            description={
              supportsOnDemandLibrary
                ? "Already discoverable on demand via search_skills — pin only what this agent needs on every run."
                : undefined
            }
            count={filteredAvailable.length}
          >
            {filteredAvailable.length > 0 ? (
              filteredAvailable.map((row) => renderRow(row, "available"))
            ) : (
              <SectionEmpty>
                {search
                  ? supportsOnDemandLibrary
                    ? "No library skills match your search."
                    : "No available skills match your search."
                  : libraryEmpty
                    ? "Import skills into the organization library to enable them here."
                    : supportsOnDemandLibrary
                      ? "Every library skill is pinned on this agent."
                      : "Every library skill is enabled on this agent."}
              </SectionEmpty>
            )}
          </SkillSection>

          {detectedRows.length > 0 ? (
            <Collapsible open={detectedOpen} onOpenChange={setDetectedOpen}>
              <div className="overflow-hidden rounded-lg border border-border">
                <CollapsibleTrigger className="flex w-full items-center gap-2 bg-muted/50 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <ChevronDown
                    className={cn(
                      "h-3.5 w-3.5 text-muted-foreground transition-transform",
                      detectedOpen ? "" : "-rotate-90",
                    )}
                  />
                  <span className="text-xs font-medium text-muted-foreground">
                    Automatic and detected skills (read-only)
                  </span>
                  <span className={uiStyle("text-xs text-muted-foreground/70", "text-xs text-muted-foreground")}>{filteredDetected.length}</span>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  {filteredDetected.length > 0 ? (
                    filteredDetected.map((row) => (
                      <AgentSkillRow key={row.key} variant="readonly" data={row} />
                    ))
                  ) : (
                    <SectionEmpty>No detected skills match your search.</SectionEmpty>
                  )}
                </CollapsibleContent>
              </div>
            </Collapsible>
          ) : null}

          <div className="text-xs text-muted-foreground">
            Adapter: {adapterLabels[agent.adapterType] ?? agent.adapterType}
          </div>
        </div>
      )}
    </div>
  );
}

function SaveStatusChip({
  pending,
  unsaved,
  error,
}: {
  pending: boolean;
  unsaved: boolean;
  error: boolean;
}) {
  if (pending) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Saving…
      </span>
    );
  }
  if (error) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-destructive">
        <AlertCircle className="h-3.5 w-3.5" />
        Couldn’t save
      </span>
    );
  }
  if (unsaved) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Saving soon…
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs ${uiStyle("text-(--status-task-done)", "text-(--status-task-label-done)")}`}>
      <CheckCircle2 className="h-3.5 w-3.5" />
      Saved
    </span>
  );
}

function SkillSection({
  title,
  count,
  description,
  children,
}: {
  title: string;
  count: number;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-lg border border-border">
      <div className="bg-muted/50 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">{title}</span>
          <span className={uiStyle("text-xs text-muted-foreground/70", "count-badge")}>{count}</span>
        </div>
        {description ? (
          <p className={uiStyle("mt-0.5 text-xs text-muted-foreground/80", "mt-0.5 text-xs text-muted-foreground")}>{description}</p>
        ) : null}
      </div>
      <div>{children}</div>
    </section>
  );
}

function SectionEmpty({ children }: { children: React.ReactNode }) {
  return <div className="px-3 py-4 text-xs text-muted-foreground">{children}</div>;
}

function EmptyLibraryCard() {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border px-6 py-10 text-center">
      <Store className="h-8 w-8 text-muted-foreground/60" />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">No skills in the organization library</p>
        <p className="text-xs text-muted-foreground">
          Install skills to the organization, then enable them on this agent.
        </p>
      </div>
      <Button asChild variant="outline" size="sm">
        <Link to="/skills" className="no-underline">
          <Store className="h-3.5 w-3.5" />
          Browse skills store
        </Link>
      </Button>
    </div>
  );
}
