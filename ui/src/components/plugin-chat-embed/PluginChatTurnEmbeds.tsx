import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppWindow, ChevronDown, ChevronUp, Globe, Monitor, PanelRight, RotateCw } from "lucide-react";
import { api, ApiError } from "@/api/client";
import { queryViewKind } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { PluginSlotMount, type ResolvedPluginSlot } from "@/plugins/slots";
import type { PluginRenderEnvironmentContext } from "@/plugins/bridge";
import { cn } from "@/lib/utils";
import {
  usePluginChatEmbeds,
  type PluginChatEmbedGroup,
} from "./PluginChatEmbedContext";

const INLINE_RENDER_ENVIRONMENT: PluginRenderEnvironmentContext = {
  environment: "hostInline",
  launcherId: null,
  bounds: "inline",
};

function SlotIcon({ slot }: { slot: ResolvedPluginSlot }) {
  const id = slot.id.toLowerCase();
  if (id === "browser") return <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  if (id === "desktop") return <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  return <AppWindow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function PluginChatEmbedCard({ group }: { group: PluginChatEmbedGroup }) {
  const {
    issueId,
    companyId,
    projectId,
    liveInlineRunByGroup,
    dockedSidePanelByGroup,
    selectedSlotByCard,
    collapsedCards,
    selectSlot,
    activateCard,
    toggleCollapse,
    canDockToSidePanel,
    dockToSidePanel,
  } = usePluginChatEmbeds();

  const chosenSlotId = selectedSlotByCard[group.cardKey] ?? group.defaultSlotId;
  const activeSlot =
    group.availableSlots.find((slot) => slot.id === chosenSlotId)
    ?? group.availableSlots[0];

  const slotContext = useMemo(
    () => ({
      companyId,
      projectId,
      entityId: group.agentId,
      entityType: "agent" as const,
      parentEntityId: issueId,
      renderEnvironment: INLINE_RENDER_ENVIRONMENT,
    }),
    [companyId, projectId, group.agentId, issueId],
  );

  const isDockedInSidePanel = dockedSidePanelByGroup.has(group.groupKey);
  const isLiveInlineHost = liveInlineRunByGroup.get(group.groupKey) === group.runId;
  const isCollapsed = Boolean(collapsedCards[group.cardKey]);
  const showLiveMount = Boolean(activeSlot) && isLiveInlineHost && !isCollapsed && !isDockedInSidePanel;
  const availabilityPath = activeSlot?.chatEmbed?.availabilityPath ?? null;

  const availabilityQuery = useQuery({
    queryKey: [
      "plugin-chat-embed-availability",
      companyId,
      issueId,
      group.runId,
      group.agentId,
      activeSlot?.pluginKey ?? "",
      activeSlot?.id ?? "",
      activeSlot?.pluginVersion ?? "",
      activeSlot?.pluginId ?? "",
      availabilityPath ?? "",
    ],
    queryFn: ({ signal }) =>
      api.get<{ available: boolean }>(
        `/plugins/${encodeURIComponent(activeSlot!.pluginId)}/api${availabilityPath!.replace(":entityId", encodeURIComponent(group.agentId))}?runId=${encodeURIComponent(group.runId)}&issueId=${encodeURIComponent(issueId!)}`,
        { signal, cache: "no-store" },
      ),
    enabled: showLiveMount && Boolean(issueId && activeSlot && availabilityPath),
    staleTime: 0,
    retry: (failures: number, error: Error) =>
      failures < 1 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
    retryDelay: 1000,
  });

  if (!activeSlot) return null;

  const canDock = canDockToSidePanel(group.agentId, activeSlot);

  if (!showLiveMount) {
    const statusText = isDockedInSidePanel && group.isLatestForGroup
      ? "Open in side panel"
      : isCollapsed
        ? "Collapsed"
        : "Used in this turn";
    const actionLabel = isDockedInSidePanel && group.isLatestForGroup
      ? "Show in chat"
      : isCollapsed
        ? "Expand"
        : "Show live view";

    return (
      <div
        data-testid="plugin-chat-embed-collapsed"
        data-slot-id={activeSlot.id}
        className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
      >
        <SlotIcon slot={activeSlot} />
        <span className="font-medium text-foreground">{activeSlot.displayName}</span>
        <span className="text-muted-foreground">· {statusText}</span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => activateCard(group.groupKey, group.runId, group.cardKey, activeSlot.id)}
          >
            <ChevronDown className="mr-1 size-3.5" aria-hidden="true" />
            {actionLabel}
          </Button>
          {!isDockedInSidePanel && canDock ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => dockToSidePanel(group.agentId, activeSlot)}
              aria-label={`Dock ${activeSlot.displayName} to side panel`}
            >
              <PanelRight className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const availabilityKind = queryViewKind(availabilityQuery);
  const isCheckingAvailability = Boolean(availabilityPath) && availabilityKind === "loading";
  const isAvailable = !availabilityPath || (availabilityKind !== "error" && availabilityQuery.data?.available === true);

  return (
    <section
      data-testid="plugin-chat-embed"
      data-slot-id={activeSlot.id}
      aria-label={`${activeSlot.displayName} view`}
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card/70"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/70 bg-muted/25 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <SlotIcon slot={activeSlot} />
          {group.availableSlots.length <= 1 ? (
            <span className="truncate font-medium text-foreground">{activeSlot.displayName}</span>
          ) : null}
        </div>
        {group.availableSlots.length > 1 ? (
          <div
            role="tablist"
            aria-label="Embedded view mode"
            className="inline-flex items-center rounded-md border border-border/80 bg-background/70 p-0.5"
          >
            {group.availableSlots.map((slot) => {
              const selected = slot.id === activeSlot.id;
              return (
                <button
                  key={slot.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => selectSlot(group.cardKey, slot.id)}
                  className={cn(
                    "rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                    selected
                      ? "bg-accent text-accent-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {slot.displayName}
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          {canDock ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => dockToSidePanel(group.agentId, activeSlot)}
              aria-label={`Dock ${activeSlot.displayName} to side panel`}
              title="Dock to side panel"
            >
              <PanelRight className="mr-1 size-3.5" aria-hidden="true" />
              Side panel
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => toggleCollapse(group.cardKey)}
            aria-label={`Collapse ${activeSlot.displayName} view`}
            title="Collapse"
          >
            <ChevronUp className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="min-w-0 p-2">
        {isCheckingAvailability ? (
          <div
            data-testid="plugin-chat-embed-checking"
            className="flex items-center justify-center rounded-lg bg-muted/30 px-4 py-6 text-xs text-muted-foreground"
          >
            Checking {activeSlot.displayName}…
          </div>
        ) : isAvailable ? (
          <PluginSlotMount
            key={`${activeSlot.pluginId}:${activeSlot.id}:${group.agentId}`}
            slot={activeSlot}
            context={slotContext}
          />
        ) : (
          <div
            data-testid="plugin-chat-embed-unavailable"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/30 px-3 py-3 text-xs text-muted-foreground"
          >
            <span>{activeSlot.displayName} is not currently available.</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={availabilityQuery.isFetching}
              onClick={() => void availabilityQuery.refetch()}
            >
              <RotateCw className={cn("mr-1 size-3", availabilityQuery.isFetching && "animate-spin")} aria-hidden="true" />
              Retry
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * Renders runner-authenticated plugin views (such as Browser / Desktop) inline
 * below an agent's reply in both task threads and agent chat.
 */
export function PluginChatTurnEmbeds({ runId }: { runId: string | null | undefined }) {
  const { groupsByRunId } = usePluginChatEmbeds();
  const groups = runId ? groupsByRunId.get(runId) : undefined;
  if (!groups || groups.length === 0) return null;
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-3" data-testid="plugin-chat-turn-embeds">
      {groups.map((group) => (
        <PluginChatEmbedCard key={group.cardKey} group={group} />
      ))}
    </div>
  );
}
