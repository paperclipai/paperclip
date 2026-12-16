import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CONNECTION_INSTRUCTIONS_MAX_LENGTH,
  connectionInstructionContext,
  connectionInstructionsConfig,
  defaultConnectionAgentInstructions,
  getConnectableAppDefinition,
  type ConnectionAgentInstructions,
  type ConnectionInstructionTemplate,
  type ToolConnection,
  type ToolProfileEffectiveSummary,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { toolsApi } from "@/api/tools";
import { useHasCompanyLiveConnection } from "@/context/LiveUpdatesProvider";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { InlineBanner } from "@/components/InlineBanner";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export function ConnectionInstructionsEditor({ provider, template, value, onChange, disabled = false }: {
  provider: string;
  template: ConnectionInstructionTemplate;
  value: ConnectionAgentInstructions;
  onChange: (value: ConnectionAgentInstructions) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const changed = value.text !== template.text || value.template?.id !== template.id || value.template?.version !== template.version;
  return <section className="space-y-3" aria-label="Agent instructions">
    <h3 className="text-sm font-medium">Agent instructions</h3>
    <div className="flex items-center justify-between gap-4">
      <label htmlFor={id} className="text-sm">Tell agents to use {provider}</label>
      <ToggleSwitch id={id} checked={value.enabled} disabled={disabled} onCheckedChange={(enabled) => onChange({ ...value, enabled })} />
    </div>
    {!value.enabled && <InlineBanner tone="warning">Agents can still use this connection’s tools, but won’t receive these instructions.</InlineBanner>}
    {editing ? <Textarea aria-label="Instructions text" value={value.text} disabled={disabled} maxLength={CONNECTION_INSTRUCTIONS_MAX_LENGTH}
      className="min-h-40" onChange={(event) => onChange({ ...value, text: event.target.value })} />
      : <p className={cn("whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground", ANALYTICS_MASK_CLASS)}>{value.text}</p>}
    {!value.text.trim() && <p role="alert" className="text-sm text-destructive">Enter instructions.</p>}
    <div className="flex items-center gap-3">
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setEditing(!editing)}>{editing ? "Done editing" : "Edit instructions"}</Button>
      {changed && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onChange({ ...defaultConnectionAgentInstructions(template)!, enabled: value.enabled })}>Reset to default</Button>}
    </div>
  </section>;
}

export function ConnectionInstructionsSettings({ connection, provider, template, canConfigure }: {
  connection: ToolConnection;
  provider: string;
  template: ConnectionInstructionTemplate;
  canConfigure: boolean;
}) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<ConnectionAgentInstructions | null>(null);
  // A deliberately cleared setting stays off. Defaults are persisted by the server.
  const saved = connection.agentInstructions ?? { ...defaultConnectionAgentInstructions(template)!, enabled: false };
  const value = draft ?? saved;
  const mutation = useMutation({
    mutationFn: () => toolsApi.updateConnection(connection.id, { agentInstructions: value }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["tools"] });
      setDraft(null);
    },
  });
  const dirty = JSON.stringify(value) !== JSON.stringify(saved);
  return <div className="space-y-4">
    <ConnectionInstructionsEditor provider={provider} template={template} value={value} onChange={setDraft} disabled={!canConfigure || mutation.isPending} />
    {mutation.error && <div role="alert"><InlineBanner tone="danger">{describeError(mutation.error).body}</InlineBanner></div>}
    {dirty && <div className="flex items-center justify-between">
      <Button variant="ghost" disabled={mutation.isPending} onClick={() => { setDraft(null); mutation.reset(); }}>Cancel</Button>
      <Button disabled={!canConfigure || mutation.isPending || !value.text.trim()} onClick={() => mutation.mutate()}>{mutation.isPending ? "Saving…" : "Save instructions"}</Button>
    </div>}
  </div>;
}

const INITIAL_COMPANY_OPEN_FRESH_MS = 2_000;

/**
 * Shared effective-profiles query for Agent Detail panels (`AgentConnectionInstructions`
 * and `AgentAllowedConnectors`).
 *
 * `LiveUpdatesProvider` already skips fresh `["tools", companyId]` reads on the app's
 * first socket open (`isInitialOpenFreshSkippableQuery`), but a `route_sync` company
 * switch opens the target company's socket after `hasOpenedSocket` is already true and
 * calls `invalidateQueries(..., { cancelRefetch: false })`. Absorb at most that single
 * initial `false -> true` socket-open reconcile when the mount read settled moments
 * earlier; every WebSocket disconnect-to-reconnect or post-connect invalidation fetches
 * fresh server data (`{ fresh: true }` on reconnects).
 */
export function useEffectiveProfilesForAgentQuery(companyId: string, agentId: string) {
  const queryClient = useQueryClient();
  const liveConnected = useHasCompanyLiveConnection(companyId);
  const queryKey = queryKeys.tools.effectiveProfilesForAgent(companyId, agentId);
  const scopeKey = `${companyId}:${agentId}`;
  const liveConnectedRef = useRef(liveConnected);
  liveConnectedRef.current = liveConnected;
  const scopeRef = useRef<{
    scopeKey: string;
    wasConnectedAtFirstFetch: boolean | null;
    wasConnected: boolean;
    everDisconnected: boolean;
    initialConnectAt: number | null;
    absorbedInitialConnectReconcile: boolean;
  }>({
    scopeKey,
    wasConnectedAtFirstFetch: null,
    wasConnected: liveConnected,
    everDisconnected: false,
    initialConnectAt: liveConnected ? Date.now() : null,
    absorbedInitialConnectReconcile: false,
  });

  if (scopeRef.current.scopeKey !== scopeKey) {
    scopeRef.current = {
      scopeKey,
      wasConnectedAtFirstFetch: null,
      wasConnected: liveConnected,
      everDisconnected: false,
      initialConnectAt: liveConnected ? Date.now() : null,
      absorbedInitialConnectReconcile: false,
    };
  } else {
    if (scopeRef.current.wasConnected && !liveConnected) {
      scopeRef.current.everDisconnected = true;
    } else if (!scopeRef.current.wasConnected && liveConnected && !scopeRef.current.everDisconnected && scopeRef.current.initialConnectAt === null) {
      scopeRef.current.initialConnectAt = Date.now();
    }
    scopeRef.current.wasConnected = liveConnected;
  }

  return useQuery({
    queryKey,
    queryFn: () => {
      const scope = scopeRef.current;
      const connectedNow = liveConnectedRef.current;
      if (scope.wasConnectedAtFirstFetch === null) {
        scope.wasConnectedAtFirstFetch = connectedNow;
        return toolsApi.getEffectiveProfilesForAgent(companyId, agentId);
      }
      const now = Date.now();
      if (
        !scope.wasConnectedAtFirstFetch &&
        connectedNow &&
        !scope.everDisconnected &&
        !scope.absorbedInitialConnectReconcile &&
        scope.initialConnectAt !== null &&
        now - scope.initialConnectAt < INITIAL_COMPANY_OPEN_FRESH_MS
      ) {
        const existing = queryClient.getQueryState<ToolProfileEffectiveSummary>(queryKey);
        if (
          existing?.status === "success" &&
          existing.data !== undefined &&
          now - existing.dataUpdatedAt < INITIAL_COMPANY_OPEN_FRESH_MS
        ) {
          scope.absorbedInitialConnectReconcile = true;
          return Promise.resolve(existing.data);
        }
      }
      return toolsApi.getEffectiveProfilesForAgent(
        companyId,
        agentId,
        scope.everDisconnected ? { fresh: true } : undefined,
      );
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

export function AgentConnectionInstructions({ companyId, agentId }: { companyId: string; agentId: string }) {
  const query = useEffectiveProfilesForAgentQuery(companyId, agentId);
  const view = useQueryView(query);
  const sources = query.data?.installedConnections.filter((connection) => connection.agentInstructions && connection.enabled && connection.status === "active") ?? [];
  if (query.isLoading || view.kind === "reconnecting") return <p className="text-sm text-muted-foreground">Loading connection instructions…</p>;
  if (view.kind === "error") return <QueryErrorState error={query.error} action="load connection instructions" onRetry={view.retry} retrying={view.isFetching} />;
  if (!sources.length) return null;
  return <section className="mt-8 space-y-4" aria-label="From connections">
    <h3 className="text-sm font-medium">From connections</h3>
    <p className="text-sm text-muted-foreground">Enabled instructions are included when the connection is available for the task. Access can depend on the task’s responsible person and action permissions.</p>
    {sources.map((connection) => {
      const config = connectionInstructionsConfig(connection);
      const app = getConnectableAppDefinition(String(config.sourceTemplateKey ?? ""));
      const context = connectionInstructionContext(app, config);
      return <div key={connection.id} className="space-y-3 rounded-lg border border-border p-4">
        <Link className={cn("text-sm font-medium underline underline-offset-2", ANALYTICS_MASK_CLASS)} to={`/apps/${connection.id}/permissions`}>{connection.name}</Link>
        {!connection.agentInstructions!.enabled && <InlineBanner tone="warning">These instructions are turned off for this connection.</InlineBanner>}
        {context === null ? <InlineBanner tone="warning">Complete this connection’s configuration before agents receive its instructions.</InlineBanner>
          : <p className={cn("whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground", ANALYTICS_MASK_CLASS)}>{connection.agentInstructions!.text}</p>}
      </div>;
    })}
  </section>;
}
