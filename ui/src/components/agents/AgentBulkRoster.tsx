import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Columns3, Pencil, X } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { bindAccount } from "@/lib/account-scope";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { getAdapterLabel } from "@/adapters/adapter-display-registry";
import { bulkAgentDisabledReason, bulkAgentHarness } from "@/lib/bulk-agent-settings";
import { useCloudHarnessPolicy } from "@/hooks/useCloudHarnessPolicy";
import { useAgentRosterColumnPreferences } from "@/hooks/useAgentRosterColumnPreferences";
import { resolveAgentCreatorProfile } from "@/lib/agent-creator";
import { buildAgentRosterModelUpgrades } from "@/lib/agent-model-upgrade";
import { agentRosterColumns, type AgentRosterColumnId } from "@/lib/agent-roster-columns";
import { AgentModelUpgradeButton } from "./AgentModelUpgradeButton";
import { buildAgentRosterIndex } from "@/lib/agent-roster-filters";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { cn, relativeTime } from "@/lib/utils";
import { Identity } from "@/components/Identity";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { AgentStatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FlyoutAppearanceProvider, FlyoutHeader, FlyoutOptions } from "@/components/ui/flyout";

const AgentBulkSettingsSheet = lazy(() => import("./AgentBulkSettingsSheet").then(m => ({ default: m.AgentBulkSettingsSheet })));

function AgentRosterColumnSettings({
  visibleColumnSet,
  onToggleColumn,
  onResetDefaults,
}: {
  visibleColumnSet: ReadonlySet<AgentRosterColumnId>;
  onToggleColumn: (column: AgentRosterColumnId, enabled: boolean) => void;
  onResetDefaults: () => void;
}) {
  return (
    <FlyoutAppearanceProvider>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="task-list-settings-trigger"
            title="Columns"
            aria-label="Columns"
          >
            <Columns3 aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="task-list-options" aria-label="Columns">
          <DropdownMenuLabel asChild>
            <FlyoutHeader className="task-list-options-heading">Columns</FlyoutHeader>
          </DropdownMenuLabel>
          <FlyoutOptions className="task-list-options-items">
            {agentRosterColumns.map((column) => (
              <DropdownMenuCheckboxItem
                key={column.id}
                className="task-list-options-item"
                checked={visibleColumnSet.has(column.id)}
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={(checked) => onToggleColumn(column.id, checked === true)}
              >
                {column.label}
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuItem
              className="task-list-options-reset"
              onSelect={(event) => {
                event.preventDefault();
                onResetDefaults();
              }}
            >
              Reset defaults
            </DropdownMenuItem>
          </FlyoutOptions>
        </DropdownMenuContent>
      </DropdownMenu>
    </FlyoutAppearanceProvider>
  );
}

/** Shared by both roster layouts. Mount with a company key to isolate selection. */
export function AgentBulkRoster({ companyId, agents, visibleAgents, renderAgent, renderChat, renderStatus, renderEnvironment, renderLastRun }: {
  companyId: string; agents: Agent[]; visibleAgents: Agent[]; renderAgent: (agent: Agent) => ReactNode;
  renderChat?: (agent: Agent) => ReactNode;
  renderStatus?: (agent: Agent) => ReactNode;
  renderEnvironment?: (agent: Agent) => ReactNode;
  renderLastRun?: (agent: Agent) => ReactNode;
}) {
  const client = useQueryClient();
  const harnessPolicy = useCloudHarnessPolicy();
  const openingRef = useRef(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const selectionRevision = useRef(0);
  const changeSelection = (next: SetStateAction<string[]>) => {
    selectionRevision.current += 1;
    setSelected(next);
  };
  const [editing, setEditing] = useState<Agent[] | null>(null);
  const [notice, setNotice] = useState("");
  const { columns: visibleColumns, toggleColumn, resetColumns } = useAgentRosterColumnPreferences(companyId);
  const visibleColumnSet = useMemo(() => new Set<AgentRosterColumnId>(visibleColumns), [visibleColumns]);
  const showCreatedBy = visibleColumnSet.has("createdBy");
  const accounts = useQuery(aiConnectionsQueryOptions(companyId));
  const userDirectory = useQuery(companyUserDirectoryQueryOptions(companyId, { enabled: showCreatedBy }));
  const userDirectoryView = useQueryView(userDirectory);
  const userDirectoryFailed = showCreatedBy && userDirectoryView.kind === "error" && userDirectory.data === undefined;
  const userProfiles = useMemo(
    () => buildCompanyUserProfileMap(userDirectory.data?.users),
    [userDirectory.data?.users],
  );
  const directoryLoaded = userDirectory.data !== undefined;
  const visible = visibleAgents;
  const rosterIndex = useMemo(() => buildAgentRosterIndex(agents, accounts.data), [agents, accounts.data]);
  const modelUpgradesByAgentId = useMemo(
    () => buildAgentRosterModelUpgrades(agents, accounts.data, harnessPolicy),
    [agents, accounts.data, harnessPolicy],
  );
  const selectable = visible.filter(a => !bulkAgentDisabledReason(a, harnessPolicy));
  const selectedAgents = useMemo(() => agents.filter(a => selected.includes(a.id) && !bulkAgentDisabledReason(a, harnessPolicy)), [agents, selected, harnessPolicy]);
  const [lastSelection, setLastSelection] = useState<Agent[]>([]);
  useEffect(() => { if (selectedAgents.length) setLastSelection(selectedAgents); }, [selectedAgents]);
  // Retain the card contents while it drops out, so its width does not collapse mid-animation.
  const actionAgents = selectedAgents.length ? selectedAgents : lastSelection;
  const groups = [...new Set(actionAgents.map(bulkAgentHarness))];
  const all = selectable.length > 0 && selectable.every(a => selected.includes(a.id));
  const some = selectable.some(a => selected.includes(a.id));
  const hidden = actionAgents.filter(a => !visible.includes(a)).length;
  const toggleAll = () => changeSelection(all ? selected.filter(id => !selectable.some(a => a.id === id)) : [...new Set([...selected, ...selectable.map(a => a.id)])]);

  async function openEditor(harness: string) {
    if (openingRef.current) return;
    openingRef.current = true; setOpening(true); setOpenError("");
    const account = bindAccount(client);
    const revision = selectionRevision.current;
    try {
      await account.whenAccountReady();
      if (!account.isCurrentAccount() || revision !== selectionRevision.current) return;
      const complete = await Promise.all(selectedAgents.filter(a => bulkAgentHarness(a) === harness)
        .map(a => agentsApi.get(a.id, companyId, { cache: "no-store", fresh: true })));
      if (!account.isCurrentAccount() || revision !== selectionRevision.current) return;
      // The display cache excludes private runtime fields. Only complete,
      // freshly authorized agents can become the editor's optimistic base.
      if (complete.some(a => a.companyId !== companyId || bulkAgentHarness(a) !== harness || bulkAgentDisabledReason(a, harnessPolicy))) {
        setOpenError("The selected agents changed. Refresh the roster and select them again.");
        return;
      }
      setEditing(complete);
    } catch (error) {
      if (account.isCurrentScope() && revision === selectionRevision.current) setOpenError(describeError(error).body);
    } finally { openingRef.current = false; setOpening(false); }
  }

  return <div className="space-y-4">
    {createPortal(<div role="region" aria-label="Bulk actions" aria-hidden={selectedAgents.length === 0} inert={selectedAgents.length === 0}
      data-state={selectedAgents.length > 0 ? "open" : "closed"} className="agent-selection-bar flex flex-wrap items-center gap-3 rounded-lg border bg-background p-3">
      <span className="text-sm font-medium">{actionAgents.length} selected</span>
      {hidden > 0 && <span className="text-xs text-muted-foreground">{hidden} hidden by filters</span>}
      {groups.length > 1 && <span className="text-xs text-muted-foreground">Choose a harness to edit</span>}
      <div className="flex flex-1 flex-wrap items-center justify-end gap-2">{groups.map(h => <Button key={h} size="sm" variant="outline" disabled={opening} onClick={() => void openEditor(h)}>
        <Pencil className="size-3.5" aria-hidden />{groups.length === 1 ? "Edit connection & model" : `Edit ${actionAgents.filter(a => bulkAgentHarness(a) === h).length} ${getAdapterLabel(h)}`}
      </Button>)}<Button size="icon-sm" variant="ghost" aria-label="Clear selection" onClick={() => changeSelection([])}><X className="size-4" /></Button></div>
    </div>, document.body)}
    {opening && <p role="status" className="text-sm text-muted-foreground">Loading current agent settings…</p>}
    {openError && <p role="alert" className="text-sm text-destructive">{openError}</p>}
    {userDirectoryFailed && (
      <QueryErrorState
        size="inline"
        error={userDirectoryView.error}
        action="load creator details"
        onRetry={userDirectoryView.retry}
        retrying={userDirectoryView.isFetching}
      />
    )}
    {notice && <p role="status" className="flex items-center gap-2 text-sm"><Check className="size-4" aria-hidden />{notice}</p>}
    <div className="overflow-x-auto"><table aria-label="Agent roster" className="agent-roster w-full border-separate border-spacing-y-0.5 text-left text-sm">
      <thead className="group/roster-head text-xs text-muted-foreground [&_th]:border-b [&_th]:border-border/60 [&_th]:px-3 [&_th]:py-2.5 [&_th]:font-normal"><tr>
        <th className="w-10">
          <span className={cn(
            "inline-flex opacity-0 transition-opacity group-hover/roster-head:opacity-100 group-focus-within/roster-head:opacity-100 pointer-coarse:opacity-100",
            some && "opacity-100",
          )}>
            <Checkbox aria-label="Select all visible editable agents" checked={all ? true : some ? "indeterminate" : false} disabled={!selectable.length} onCheckedChange={toggleAll} />
          </span>
        </th>
        <th scope="col">{visible.length} {visible.length === 1 ? "agent" : "agents"}</th>
        {renderChat && <th scope="col"><span className="sr-only">Chat</span></th>}
        {visibleColumnSet.has("status") && <th scope="col">Status</th>}
        {visibleColumnSet.has("harness") && <th scope="col">Harness</th>}
        {visibleColumnSet.has("model") && <th scope="col">Default model</th>}
        {visibleColumnSet.has("connection") && <th scope="col">Connection</th>}
        {visibleColumnSet.has("environment") && <th scope="col">Environment</th>}
        {visibleColumnSet.has("lastRun") && <th scope="col">Last run</th>}
        {showCreatedBy && <th scope="col">Created by</th>}
        <th scope="col" className="w-10 text-right">
          <AgentRosterColumnSettings
            visibleColumnSet={visibleColumnSet}
            onToggleColumn={toggleColumn}
            onResetDefaults={resetColumns}
          />
        </th>
      </tr></thead>
      <tbody>{visible.map(agent => {
        const metadata = rosterIndex.byAgentId.get(agent.id)!;
        const creator = showCreatedBy
          ? resolveAgentCreatorProfile(agent.createdByUserId, userProfiles, directoryLoaded)
          : null;
        const isSelected = selectedAgents.some(a => a.id === agent.id);
        return <tr key={agent.id} data-state={selected.includes(agent.id) ? "selected" : undefined} className="group/agent-row transition-colors data-[state=selected]:bg-accent/55 hover:bg-accent/55 focus-within:bg-accent/55 [&_td]:px-3 [&_td]:align-middle [&_td:first-child]:rounded-l-lg [&_td:last-child]:rounded-r-lg">
        <td title={bulkAgentDisabledReason(agent, harnessPolicy)}>
          <span className={cn(
            "inline-flex opacity-0 transition-opacity group-hover/agent-row:opacity-100 group-focus-within/agent-row:opacity-100 pointer-coarse:opacity-100",
            (isSelected || some) && "opacity-100",
          )}>
            <Checkbox aria-label={`Select ${agent.name}`} checked={isSelected} disabled={!!bulkAgentDisabledReason(agent, harnessPolicy)} onCheckedChange={value => changeSelection(value ? [...new Set([...selected, agent.id])] : selected.filter(id => id !== agent.id))} />
          </span>
        </td>
        <td className="min-w-48 p-0">{renderAgent(agent)}</td>
        {renderChat && <td>{renderChat(agent)}</td>}
        {visibleColumnSet.has("status") && <td>{renderStatus ? renderStatus(agent) : <AgentStatusBadge status={agent.status} />}</td>}
        {visibleColumnSet.has("harness") && <td className="whitespace-nowrap text-xs">{metadata.harness.label}</td>}
        {visibleColumnSet.has("model") && (
          <td className="text-xs">
            <div className="inline-flex items-center gap-1.5">
              {(() => {
                const upgrade = modelUpgradesByAgentId.get(agent.id);
                if (!upgrade) return null;
                return (
                  <AgentModelUpgradeButton
                    companyId={companyId}
                    agent={agent}
                    upgrade={upgrade}
                    onUpgraded={(updated) => setNotice(`Upgraded ${updated.name} to ${upgrade.recommendedModel}.`)}
                  />
                );
              })()}
              <span>{metadata.model.label}</span>
            </div>
          </td>
        )}
        {visibleColumnSet.has("connection") && <td className="text-xs">{metadata.connection.label}</td>}
        {visibleColumnSet.has("environment") && (
          <td className="whitespace-nowrap text-xs text-muted-foreground">
            {renderEnvironment ? renderEnvironment(agent) : "—"}
          </td>
        )}
        {visibleColumnSet.has("lastRun") && (
          <td className="whitespace-nowrap text-xs text-muted-foreground">
            {renderLastRun ? renderLastRun(agent) : (agent.lastHeartbeatAt ? relativeTime(agent.lastHeartbeatAt) : "—")}
          </td>
        )}
        {showCreatedBy && (
          <td className="text-xs">
            {creator ? (
              <Identity
                name={creator.label}
                avatarUrl={creator.avatarUrl}
                size="sm"
                className={creator.isFormerMember ? "max-w-44 text-muted-foreground" : "max-w-44"}
              />
            ) : userDirectoryFailed && agent.createdByUserId ? (
              <span className="text-muted-foreground">Could not load</span>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </td>
        )}
        <td aria-hidden="true" />
      </tr>;
      })}</tbody>
    </table></div>
    {!visible.length && <p className="py-8 text-center text-sm text-muted-foreground">No agents match these filters.</p>}
    {editing && <Suspense fallback={<p role="status" className="text-sm text-muted-foreground">Loading editor…</p>}><AgentBulkSettingsSheet companyId={companyId} agents={editing} totalSelected={selectedAgents.length} onClose={(updatedIds, complete) => {
      setEditing(null);
      if (updatedIds.length) {
        changeSelection(ids => ids.filter(id => !(complete ? editing.map(a => a.id) : updatedIds).includes(id)));
        setNotice(`Updated ${updatedIds.length} ${getAdapterLabel(bulkAgentHarness(editing[0]))} ${updatedIds.length === 1 ? "agent" : "agents"}.`);
      }
    }} /></Suspense>}
  </div>;
}
