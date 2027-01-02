import { AgentAvatar } from "@/components/AgentAvatar";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Ban, Check, FlaskConical, Loader2, RefreshCw, Search, ShieldQuestion } from "lucide-react";
import type { Agent, ToolCatalogEntry, ToolConnectionCapabilities } from "@paperclipai/shared";
import { useSearchParams } from "@/lib/router";
import { AgentMultiSelect } from "@/components/AgentMultiSelect";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioCardGroup } from "@/components/ui/radio-card";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { type InstallState } from "@/lib/tool-installs";
import { QuarantinedActionsReview } from "./SetupPanel";
import { ActionTestDialog } from "./ActionTestDialog";
import { ACTION_PAGE_SIZE } from "./constants";
import { ProviderToolIcon } from "@/components/ProviderToolIcon";
import { actionLabel } from "./action-permissions";
import type { FormattedActionExtraApproval } from "./saved-permissions";

/** Action rows without a provider icon show none, as before. */
function NoIcon() {
  return null;
}
import type { AccessDraft, AppDetailSectionProps } from "./types";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const NOTE = "rounded-2xl bg-muted/50 px-4 py-3 text-sm text-muted-foreground";

type ActionPermission = "off" | "ask" | "allowed";
type ActionKindFilter = "all" | "read" | "write";

export type ScopedActionControls = { entryId: string; content: ReactNode };

export function PermissionsPanel({
  afterAgentAccess,
  connectionId,
  appName,
  agents,
  access,
  install,
  readOnly,
  canChange,
  quarantined,
  enabledIds,
  askFirstIds,
  extraApprovalById,
  pending,
  onSaveAccess,
  onSetActionPermission,
  onReviewQuarantined,
  onRefreshActions,
  refreshPending,
  capabilities,
  permissionChangeWarning,
  actions,
  actionsToolbar,
  actionsSummary,
  scopedAction,
  scopedActionReview,
}: Pick<
  AppDetailSectionProps,
  | "appName"
  | "agents"
  | "access"
  | "readOnly"
  | "canChange"
  | "quarantined"
  | "enabledIds"
  | "askFirstIds"
  | "pending"
> & {
  connectionId: string;
  install: InstallState;
  onSaveAccess: (next: AccessDraft) => void;
  onSetActionPermission: (ids: string[], next: ActionPermission) => void;
  onReviewQuarantined: (enabledIds: string[]) => void;
  onRefreshActions: () => void;
  refreshPending: boolean;
  capabilities: ToolConnectionCapabilities | undefined;
  permissionChangeWarning?: string;
  extraApprovalById?: ReadonlyMap<string, FormattedActionExtraApproval>;
  /** A credential-only connection can supply its account controls instead of tool actions. */
  actions?: ReactNode;
  actionsToolbar?: ReactNode;
  actionsSummary?: ReactNode;
  scopedAction?: ScopedActionControls;
  scopedActionReview?: ReactNode;
  /** Supplemental agent settings share the existing connection configuration page. */
  afterAgentAccess?: ReactNode;
}) {
  const [searchParams] = useSearchParams();
  return (
    <div className="flex flex-col gap-8">
      <AgentAccessSection
        agents={agents}
        access={access}
        install={install}
        capabilities={capabilities}
        disabled={pending}
        onSave={onSaveAccess}
      />
      {afterAgentAccess}
      {actions !== undefined ? actions : <ActionsSection
        key={connectionId}
        connectionId={connectionId}
        appName={appName}
        readOnly={readOnly}
        canChange={canChange}
        quarantined={quarantined}
        enabledIds={enabledIds}
        askFirstIds={askFirstIds}
        extraApprovalById={extraApprovalById}
        disabled={pending}
        refreshPending={refreshPending}
        focusId={searchParams.get("focus")}
        canConfigure={capabilities?.canConfigure ?? false}
        permissionChangeWarning={permissionChangeWarning}
        onSetPermission={onSetActionPermission}
        onReviewQuarantined={onReviewQuarantined}
        onRefreshActions={onRefreshActions}
        actionsToolbar={actionsToolbar}
        actionsSummary={actionsSummary}
        scopedAction={scopedAction}
        scopedActionReview={scopedActionReview}
      />}
    </div>
  );
}

function AgentAccessSection({
  agents,
  access,
  install,
  capabilities,
  disabled,
  onSave,
}: {
  agents: Agent[];
  access: AccessDraft;
  install: InstallState;
  capabilities: ToolConnectionCapabilities | undefined;
  disabled: boolean;
  onSave: (next: AccessDraft) => void;
}) {
  const liveAgents = useMemo(() => agents.filter((agent) => agent.status !== "terminated"), [agents]);
  const canManage = capabilities?.canConfigure ?? false;
  const editableAgentIds = capabilities?.editableAgentIds;
  const selectableAgents = useMemo(() => {
    if (!editableAgentIds) return liveAgents;
    const editable = new Set(editableAgentIds);
    return liveAgents.filter((agent) => editable.has(agent.id));
  }, [editableAgentIds, liveAgents]);
  const selectedAgents = liveAgents.filter((agent) => access.agentIds.has(agent.id));
  const requiredAgentIds = install.agentIds;

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4">
        <h2 className="text-sm text-muted-foreground">Which agents can use this connection?</h2>
        {disabled ? <span className="text-xs text-muted-foreground">Saving…</span> : null}
      </div>

      {canManage ? (
        <div className="space-y-3">
          <RadioCardGroup
            ariaLabel="Which agents can use this connection"
            value={access.mode}
            disabled={disabled}
            className="*:rounded-2xl sm:grid-cols-2"
            onValueChange={(next) => {
              if (next === "all") onSave({ mode: "all", agentIds: new Set() });
              else onSave({
                mode: "specific",
                agentIds: new Set([...access.agentIds, ...requiredAgentIds]),
              });
            }}
            options={[
              {
                value: "specific",
                title: "Just agents I pick",
                description: install.onAll
                  ? "Unavailable while this connection is installed for every agent."
                  : "Available only to selected agents.",
                disabled: install.onAll,
              },
              {
                value: "all",
                title: "Any agent",
                description: "Available to standard agents. Low-trust agents need a dedicated connection.",
              },
            ]}
          />

          {access.mode === "specific" ? (
            <AgentMultiSelect
              agents={selectableAgents}
              selectedAgentIds={access.agentIds}
              disabled={disabled}
              triggerLabel={access.agentIds.size === 0
                ? "Choose agents"
                : `${access.agentIds.size} ${access.agentIds.size === 1 ? "agent" : "agents"} selected`}
              emptyMessage="You cannot edit any agents yet."
              isAgentDisabled={(agent) => requiredAgentIds.has(agent.id)}
              getDescription={(agent) => requiredAgentIds.has(agent.id) ? "Required by this connection's install setting" : agent.title}
              onChange={(agentIds) => onSave({
                mode: "specific",
                agentIds: new Set([...agentIds, ...requiredAgentIds]),
              })}
            />
          ) : null}
        </div>
      ) : access.mode === "all" ? (
        <p className={NOTE}>Any standard agent can use this connection. Low-trust agents need a dedicated connection.</p>
      ) : selectedAgents.length === 0 ? (
        <p className={NOTE}>No agents can use this connection.</p>
      ) : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl bg-muted/50">
          {selectedAgents.map((agent) => (
            <div key={agent.id} className="flex min-h-11 items-center gap-2 px-4 py-2 text-sm">
              <AgentAvatar agent={agent} size={16} className="h-4 w-4 shrink-0 text-muted-foreground"/>
              <span className="min-w-0 flex-1 truncate text-foreground">{agent.name}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function ActionsSection({
  connectionId,
  appName,
  readOnly,
  canChange,
  quarantined,
  enabledIds,
  askFirstIds,
  extraApprovalById,
  disabled,
  refreshPending,
  focusId,
  canConfigure,
  permissionChangeWarning,
  onSetPermission,
  onReviewQuarantined,
  onRefreshActions,
  actionsToolbar,
  actionsSummary,
  scopedAction,
  scopedActionReview,
}: {
  connectionId: string;
  appName: string;
  readOnly: ToolCatalogEntry[];
  canChange: ToolCatalogEntry[];
  quarantined: ToolCatalogEntry[];
  enabledIds: Set<string>;
  askFirstIds: Set<string>;
  extraApprovalById?: ReadonlyMap<string, FormattedActionExtraApproval>;
  disabled: boolean;
  refreshPending: boolean;
  focusId?: string | null;
  canConfigure: boolean;
  permissionChangeWarning?: string;
  onSetPermission: (ids: string[], next: ActionPermission) => void;
  onReviewQuarantined: (enabledIds: string[]) => void;
  onRefreshActions: () => void;
  actionsToolbar?: ReactNode;
  actionsSummary?: ReactNode;
  scopedAction?: ScopedActionControls;
  scopedActionReview?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<ActionKindFilter>("all");
  const [showPermissionChangeWarning, setShowPermissionChangeWarning] = useState(false);
  const sortedRead = useMemo(() => [...readOnly].sort(byName), [readOnly]);
  const sortedWrite = useMemo(() => [...canChange].sort(byName), [canChange]);
  const needle = query.trim().toLowerCase();
  const visibleRead = useMemo(() => kindFilter === "write" ? [] : sortedRead.filter(entry => matchesAction(entry, needle)), [kindFilter, needle, sortedRead]);
  const visibleWrite = useMemo(() => kindFilter === "read" ? [] : sortedWrite.filter(entry => matchesAction(entry, needle)), [kindFilter, needle, sortedWrite]);
  const setPermission = useCallback((ids: string[], next: ActionPermission) => {
    setShowPermissionChangeWarning(true);
    onSetPermission(ids, next);
  }, [onSetPermission]);
  const visibleCount = visibleRead.length + visibleWrite.length;

  return (
    <TooltipProvider>
    <section className="flex flex-col gap-3">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2 px-4">
        <div>
          <h2 className="text-sm text-muted-foreground">Actions</h2>
          {actionsSummary ? <p className="mt-0.5 text-xs text-muted-foreground">{actionsSummary}</p> : null}
        </div>
        {canConfigure ? (
          <div className="flex items-center gap-2">
            {disabled ? <span className="text-xs text-muted-foreground">Saving…</span> : null}
            <Button
              variant="ghost"
              size="sm"
              className={cn("h-8 text-muted-foreground", !actionsToolbar && "-mr-2")}
              onClick={onRefreshActions}
              disabled={refreshPending || disabled}
            >
              {refreshPending ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              Refresh actions
            </Button>
            {actionsToolbar}
          </div>
        ) : null}
      </div>

      {scopedActionReview}

      {canConfigure && quarantined.length > 0 ? (
        <QuarantinedActionsReview
          entries={quarantined}
          disabled={disabled}
          onSubmit={onReviewQuarantined}
        />
      ) : null}

      {permissionChangeWarning && showPermissionChangeWarning ? (
        <InlineBanner tone="warning" compact>
          {permissionChangeWarning}
        </InlineBanner>
      ) : null}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-(--sz-12rem) flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Find an action"
              placeholder="Find an action…"
              className="pl-9"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <FilterChip label={`All ${readOnly.length + canChange.length}`} active={kindFilter === "all"} onClick={() => setKindFilter("all")} />
          <FilterChip label={`Read ${readOnly.length}`} active={kindFilter === "read"} onClick={() => setKindFilter("read")} />
          <FilterChip label={`Write ${canChange.length}`} active={kindFilter === "write"} onClick={() => setKindFilter("write")} />
        </div>
        <p className="px-4 text-xs text-muted-foreground tabular-nums">{visibleCount} {visibleCount === 1 ? "match" : "matches"}, sorted A–Z</p>
      </div>

      {visibleCount === 0 ? (
        <div className={NOTE}>
          No actions match “{query}”. Clear the search to see them all.
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <ActionGroup
            key={`read:${needle}:${kindFilter}`}
            kind="read"
            label="Read"
            title={`Read (${visibleRead.length})`}
            actions={visibleRead}
            connectionId={connectionId}
            appName={appName}
            enabledIds={enabledIds}
            askFirstIds={askFirstIds}
            extraApprovalById={extraApprovalById}
            disabled={disabled}
            focusId={focusId}
            canConfigure={canConfigure}
            onSetPermission={setPermission}
            scopedAction={scopedAction}
          />
          <ActionGroup
            key={`write:${needle}:${kindFilter}`}
            kind="write"
            label="Write"
            title={`Write (${visibleWrite.length})`}
            actions={visibleWrite}
            connectionId={connectionId}
            appName={appName}
            enabledIds={enabledIds}
            askFirstIds={askFirstIds}
            extraApprovalById={extraApprovalById}
            disabled={disabled}
            focusId={focusId}
            canConfigure={canConfigure}
            onSetPermission={setPermission}
            scopedAction={scopedAction}
          />
        </div>
      )}
    </section>
    </TooltipProvider>
  );
}

function FilterChip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex h-9 items-center rounded-lg px-3 text-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}


function byName(a: ToolCatalogEntry, b: ToolCatalogEntry) {
  return actionLabel(a).localeCompare(actionLabel(b));
}

function matchesAction(entry: ToolCatalogEntry, needle: string) {
  return !needle || actionLabel(entry).toLowerCase().includes(needle)
    || (entry.description ?? "").toLowerCase().includes(needle);
}

function ActionGroup({
  kind,
  label,
  title,
  actions,
  connectionId,
  appName,
  enabledIds,
  askFirstIds,
  extraApprovalById,
  disabled,
  focusId,
  canConfigure,
  onSetPermission,
  scopedAction,
}: {
  kind: "read" | "write";
  /** The visible name; `title` keeps the count in the name assistive tech and tests read. */
  label: string;
  title: string;
  actions: ToolCatalogEntry[];
  connectionId: string;
  appName: string;
  enabledIds: Set<string>;
  askFirstIds: Set<string>;
  extraApprovalById?: ReadonlyMap<string, FormattedActionExtraApproval>;
  disabled: boolean;
  focusId?: string | null;
  canConfigure: boolean;
  onSetPermission: (ids: string[], next: ActionPermission) => void;
  scopedAction?: ScopedActionControls;
}) {
  const [visibleLimit, setVisibleLimit] = useState(ACTION_PAGE_SIZE);
  const visibleActions = actions.slice(0, visibleLimit);
  const focusedAction = focusId ? actions.find(action => action.id === focusId) : undefined;
  if (focusedAction && !visibleActions.includes(focusedAction)) visibleActions.push(focusedAction);
  if (actions.length === 0) return null;
  const bulkActions = scopedAction ? actions.filter(action => action.id !== scopedAction.entryId) : actions;
  const includesScopedAction = bulkActions.length !== actions.length;
  const bulkLabel = includesScopedAction ? `Set other actions in ${title}` : `Set every action in ${title}`;
  const groupValue = (() => {
    if (bulkActions.length === 0) return "";
    const first = actionPermission(bulkActions[0]!.id, enabledIds, askFirstIds);
    return bulkActions.every((action) => actionPermission(action.id, enabledIds, askFirstIds) === first)
      ? first
      : "";
  })();
  return (
    <div className="overflow-hidden rounded-2xl bg-muted/50">
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 px-4">
        <h3 aria-label={title} className="flex items-baseline gap-2 text-sm font-semibold text-foreground">
          {label}
          <span className="count-badge font-normal text-muted-foreground tabular-nums">{actions.length}</span>
        </h3>
        {canConfigure && bulkActions.length > 0 ? (
          // PAP-659 C6b: set the whole group at once, so narrowing a fresh
          // connection's writes is one choice rather than one per action;
          // per-row overrides stay underneath.
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="sr-only">{bulkLabel}</span>
            <select
              aria-label={bulkLabel}
              value={groupValue}
              disabled={disabled}
              onChange={(event) => {
                // One change for the whole group: each row's setter rebuilds the
                // full permission set from the same render, so looping it lets
                // the last call overwrite the others.
                onSetPermission(bulkActions.map(action => action.id), event.target.value as ActionPermission);
              }}
              className="h-8 rounded-lg bg-transparent px-2 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {groupValue === "" ? <option value="">Mixed</option> : null}
              {PERMISSION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{`${includesScopedAction ? "Set other actions" : "Set all"}: ${option.label}`}</option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <div className="divide-y divide-border border-t border-border">
        {visibleActions.map((action) => (
          <ActionRow
            key={action.id}
            action={action}
            connectionId={connectionId}
            appName={appName}
            value={actionPermission(action.id, enabledIds, askFirstIds)}
            extraApproval={extraApprovalById?.get(action.id)}
            disabled={disabled}
            focused={focusId === action.id}
            canConfigure={canConfigure}
            onSetPermission={onSetPermission}
            scopedControls={scopedAction?.entryId === action.id ? scopedAction.content : undefined}
          />
        ))}
      </div>
      {visibleLimit < actions.length ? (
        <div className="border-t border-border px-2 py-2">
          <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setVisibleLimit(limit => limit + ACTION_PAGE_SIZE)}>
            Show more {kind} actions
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const PERMISSION_OPTIONS: Array<{
  value: ActionPermission;
  label: string;
  description: string;
  icon: typeof Ban;
}> = [
  { value: "off", label: "Off", description: "Agents cannot run this action.", icon: Ban },
  { value: "ask", label: "Ask first", description: "A human must approve each call.", icon: ShieldQuestion },
  { value: "allowed", label: "Allowed", description: "Runs without approval.", icon: Check },
];

const ActionRow = memo(function ActionRow({
  action,
  connectionId,
  appName,
  value,
  extraApproval,
  disabled,
  focused,
  canConfigure,
  onSetPermission,
  scopedControls,
}: {
  action: ToolCatalogEntry;
  connectionId: string;
  appName: string;
  value: ActionPermission;
  extraApproval?: FormattedActionExtraApproval;
  disabled: boolean;
  focused: boolean;
  canConfigure: boolean;
  onSetPermission: (ids: string[], next: ActionPermission) => void;
  scopedControls?: ReactNode;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [testOpen, setTestOpen] = useState(false);
  const title = actionLabel(action);

  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focused]);

  return (
    <>
      <div
        ref={rowRef}
        className={cn(
          "flex flex-col gap-3 px-4 py-3",
          scopedControls === undefined && "sm:flex-row sm:items-center",
          focused && "bg-primary/5 ring-2 ring-primary/40 ring-inset",
        )}
        data-action-id={action.id}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {action.icons?.length ? (
              <ProviderToolIcon icons={action.icons} fallback={NoIcon} className="h-4 w-4 shrink-0" testId="app-action-icon" />
            ) : null}
            <span className="text-sm font-medium text-foreground">{title}</span>
            {/* PAP-659 C7: the gate is only as good as the classifier, so say
                what each action was classified as. A misfiled tool is then one
                glance to spot and one click to move. */}
            <span
              className="rounded-md bg-foreground/5 px-1.5 py-px text-xs text-muted-foreground"
              title={`Paperclip classified this action as ${action.riskLevel}`}
            >
              {action.riskLevel}
            </span>
            {value === "allowed" && extraApproval ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-px text-xs text-(--status-task-icon-todo)"
                    data-testid="action-extra-approval"
                  >
                    <ShieldQuestion className="h-3 w-3 shrink-0" aria-hidden />
                    {extraApproval.label}
                  </span>
                </TooltipTrigger>
                <TooltipContent className={ANALYTICS_MASK_CLASS} side="top">
                  {extraApproval.detail}
                </TooltipContent>
              </Tooltip>
            ) : null}
          </div>
          {action.description ? (
            <div className="truncate text-xs text-muted-foreground">{action.description}</div>
          ) : null}
        </div>
        {scopedControls !== undefined ? scopedControls : <div className="flex shrink-0 items-center gap-2">
          {canConfigure ? (
              <div
                role="radiogroup"
                aria-label={`${title} permission`}
                className="inline-flex rounded-lg bg-foreground/5 p-0.5"
              >
              {PERMISSION_OPTIONS.map((option) => {
                const Icon = option.icon;
                const selected = option.value === value;
                return (
                  <Tooltip key={option.value}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={`${title}: ${option.label}`}
                        disabled={disabled}
                        onClick={() => onSetPermission([action.id], option.value)}
                        className={cn(
                          "flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors",
                          "hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                          "disabled:cursor-not-allowed disabled:opacity-50",
                          selected && "bg-background text-foreground shadow-xs",
                        )}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent className={ANALYTICS_MASK_CLASS} side="top">
                      <span className="font-medium">{option.label}</span> — {option.description}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
              </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              {PERMISSION_OPTIONS.find((option) => option.value === value)?.label}
            </span>
          )}
          <Button type="button" size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setTestOpen(true)}>
            <FlaskConical aria-hidden />
            Test
          </Button>
        </div>}
      </div>
      {testOpen ? <ActionTestDialog
        connectionId={connectionId}
        appName={appName}
        entry={action}
        open={testOpen}
        onOpenChange={setTestOpen}
      /> : null}
    </>
  );
});

function actionPermission(
  id: string,
  enabledIds: Set<string>,
  askFirstIds: Set<string>,
): ActionPermission {
  if (!enabledIds.has(id)) return "off";
  return askFirstIds.has(id) ? "ask" : "allowed";
}
