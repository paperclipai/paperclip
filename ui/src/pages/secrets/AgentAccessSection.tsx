import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus, X } from "lucide-react";
import { agentsApi } from "../../api/agents";
import { describeError } from "@/api/errors";
import { AgentAvatar } from "../../components/AgentAvatar";
import { envKeyFromSecretName } from "../../components/environment-variables-editor/model";
import { useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToastActions } from "../../context/ToastContext";
import { queryKeys } from "../../lib/queryKeys";
import { SECRETS_READ_QUERY_OPTIONS } from "../../lib/secrets-queries";
import {
  ENV_KEY_PATTERN,
  apiAliasesReferencingSecret,
  envKeysReferencingSecret,
  grantAgentsSecretAccess,
  revokeAgentSecretAccess,
  type AgentAccessReference,
} from "./agent-secret-access";
import { splitSecretPath } from "./secret-path";

const detailSectionTitle = "text-xs font-medium text-muted-foreground";

function secretLeafName(name: string): string {
  return splitSecretPath(name).at(-1) ?? name;
}

function readableErrorMessage(error: unknown): string {
  return describeError(error).body;
}

function formatGrantFailure(agentName: string | undefined, error: unknown): string {
  const message = readableErrorMessage(error);
  if (!agentName || message.toLowerCase().includes(agentName.toLowerCase())) {
    return message;
  }
  return `${agentName}: ${message}`;
}

export function AgentAccessSection({
  companyId,
  reference,
}: {
  companyId: string;
  reference: AgentAccessReference;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [addOpen, setAddOpen] = useState(false);
  const [selectedAgentIds, setSelectedAgentIds] = useState<Set<string>>(() => new Set());
  const [agentFilter, setAgentFilter] = useState("");
  const [envKey, setEnvKey] = useState("");
  const [envKeyDirty, setEnvKeyDirty] = useState(false);
  const [grantErrors, setGrantErrors] = useState<string[]>([]);
  const [accessError, setAccessError] = useState<string | null>(null);
  const referenceId = reference.kind === "company" ? reference.secret.id : reference.definition.id;
  const referenceName = reference.kind === "company" ? reference.secret.name : reference.definition.name;

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    ...SECRETS_READ_QUERY_OPTIONS,
  });
  const agentsView = useQueryView(agentsQuery);
  const agents = useMemo(
    () => (agentsQuery.data ?? []).filter((agent) => agent.status !== "terminated"),
    [agentsQuery.data],
  );
  const agentNameById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent.name])),
    [agents],
  );
  const agentAccess = useMemo(
    () =>
      agents
        .map((agent) => {
          const adapterConfig = (agent.adapterConfig as Record<string, unknown> | null) ?? null;
          return {
            agent,
            envKeys: envKeysReferencingSecret(adapterConfig?.env, reference),
            apiAliases: apiAliasesReferencingSecret(adapterConfig, reference),
          };
        })
        .filter((entry) => entry.envKeys.length > 0 || entry.apiAliases.length > 0),
    [agents, reference],
  );
  const grantableAgents = useMemo(
    () =>
      agents
        .filter((agent) => !agentAccess.some((entry) => entry.agent.id === agent.id))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [agents, agentAccess],
  );
  const grantableAgentIds = useMemo(
    () => new Set(grantableAgents.map((agent) => agent.id)),
    [grantableAgents],
  );
  const validSelectedAgentIds = useMemo(
    () => [...selectedAgentIds].filter((id) => grantableAgentIds.has(id)),
    [selectedAgentIds, grantableAgentIds],
  );
  const normalizedFilter = agentFilter.trim().toLowerCase();
  const filteredGrantableAgents = useMemo(
    () =>
      grantableAgents.filter((agent) =>
        `${agent.name} ${agent.title ?? ""}`.toLowerCase().includes(normalizedFilter),
      ),
    [grantableAgents, normalizedFilter],
  );

  const effectiveEnvKey = envKeyDirty
    ? envKey
    : reference.kind === "user"
      ? reference.definition.key
      : envKeyFromSecretName(secretLeafName(referenceName));

  useEffect(() => {
    setAddOpen(false);
    setSelectedAgentIds(new Set());
    setAgentFilter("");
    setEnvKey("");
    setEnvKeyDirty(false);
    setGrantErrors([]);
    setAccessError(null);
  }, [referenceId]);

  function invalidateAfterChanges(agentIds: readonly string[]) {
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
    for (const agentId of agentIds) {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) });
    }
    if (reference.kind === "company") {
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets.usage(reference.secret.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) });
    }
  }

  const grantMutation = useMutation({
    mutationFn: ({ agentIds, key }: { agentIds: string[]; key: string }) =>
      grantAgentsSecretAccess({ companyId, agentIds, envKey: key, reference }),
    onMutate: () => {
      setGrantErrors([]);
      setAccessError(null);
    },
    onSuccess: (result, variables) => {
      if (result.granted.length > 0) {
        invalidateAfterChanges(result.granted.map((agent) => agent.id));
      }
      if (result.failed.length === 0) {
        setAddOpen(false);
        setSelectedAgentIds(new Set());
        setAgentFilter("");
        setEnvKey("");
        setEnvKeyDirty(false);
        setGrantErrors([]);
        setAccessError(null);
        const body =
          result.granted.length === 1
            ? `${result.granted[0]!.name} now receives ${variables.key}`
            : `${result.granted.length} agents now receive ${variables.key}`;
        pushToast({ title: "Access granted", body, tone: "success" });
        return;
      }

      setSelectedAgentIds(new Set(result.failed.map((entry) => entry.agentId)));
      setGrantErrors(
        result.failed.map((entry) => formatGrantFailure(agentNameById.get(entry.agentId), entry.error)),
      );
      if (result.granted.length > 0) {
        pushToast({
          title: "Access partially granted",
          body: `${result.granted.length} ${result.granted.length === 1 ? "agent" : "agents"} granted ${variables.key}; ${result.failed.length} failed.`,
          tone: "info",
        });
      }
    },
    onError: (error) => {
      setGrantErrors([readableErrorMessage(error)]);
    },
  });

  const revokeMutation = useMutation({
    mutationFn: ({ agentId }: { agentId: string }) => revokeAgentSecretAccess({ companyId, agentId, reference }),
    onSuccess: (agent, variables) => {
      setAccessError(null);
      invalidateAfterChanges([variables.agentId]);
      pushToast({ title: "Access removed", body: agent.name, tone: "info" });
    },
    onError: (error) => setAccessError(readableErrorMessage(error)),
  });

  const selectedCount = validSelectedAgentIds.length;
  const envKeyValid = ENV_KEY_PATTERN.test(effectiveEnvKey);
  const canGrant = selectedCount > 0 && envKeyValid && !grantMutation.isPending;
  const loading = agentsQuery.isPending || agentsView.kind === "reconnecting";
  const unavailable = agentsView.kind === "error";

  function toggleAgentSelection(agentId: string, checked: boolean) {
    setSelectedAgentIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(agentId);
      else next.delete(agentId);
      return next;
    });
  }

  return (
    <section className="flex flex-col gap-2" aria-label="Agents that can use it">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 className={detailSectionTitle}>Agents that can use it</h3>
        {!loading && !unavailable ? (
          <Popover
            open={addOpen}
            onOpenChange={(nextOpen) => {
              setAddOpen(nextOpen);
              if (!nextOpen) {
                setAgentFilter("");
                setGrantErrors([]);
              }
            }}
          >
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="xs">
                <Plus /> Add agent
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="flex w-80 flex-col gap-3 p-3">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium" htmlFor="agent-access-filter">
                    Agents
                  </label>
                  {selectedCount > 0 ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span>{selectedCount} selected</span>
                      <button
                        type="button"
                        className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                        disabled={grantMutation.isPending}
                        onClick={() => setSelectedAgentIds(new Set())}
                      >
                        Clear
                      </button>
                    </div>
                  ) : null}
                </div>
                {grantableAgents.length === 0 ? (
                  <p className="rounded-md border border-border px-3 py-3 text-sm text-muted-foreground">
                    Every agent already has access.
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-md border border-border">
                    <div className="border-b border-border p-2">
                      <Input
                        id="agent-access-filter"
                        value={agentFilter}
                        onChange={(event) => setAgentFilter(event.target.value)}
                        placeholder="Filter agents"
                        className="h-8"
                        disabled={grantMutation.isPending}
                        autoFocus
                      />
                    </div>
                    <div className="max-h-52 overflow-y-auto py-1" role="group" aria-label="Eligible agents">
                      {filteredGrantableAgents.map((agent) => {
                        const checked = selectedAgentIds.has(agent.id);
                        return (
                          <label
                            key={agent.id}
                            className="flex cursor-pointer items-start gap-2 px-2.5 py-2 hover:bg-accent/30"
                          >
                            <Checkbox
                              checked={checked}
                              disabled={grantMutation.isPending}
                              aria-label={`Select ${agent.name}`}
                              onCheckedChange={(nextChecked) =>
                                toggleAgentSelection(agent.id, nextChecked === true)
                              }
                            />
                            <AgentAvatar
                              agent={agent}
                              size={16}
                              className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                            />
                            <span className="flex min-w-0 flex-col">
                              <span className="truncate text-sm font-medium text-foreground">{agent.name}</span>
                              {agent.title ? (
                                <span className="truncate text-xs text-muted-foreground">{agent.title}</span>
                              ) : null}
                            </span>
                          </label>
                        );
                      })}
                      {filteredGrantableAgents.length === 0 ? (
                        <div className="px-3 py-3 text-sm text-muted-foreground">No matches.</div>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium" htmlFor="agent-access-env-key">
                  Environment variable
                </label>
                <Input
                  id="agent-access-env-key"
                  value={effectiveEnvKey}
                  onChange={(event) => {
                    setEnvKeyDirty(true);
                    setEnvKey(event.target.value.toUpperCase());
                  }}
                  className="font-mono"
                  placeholder="MY_SECRET"
                  disabled={grantMutation.isPending}
                />
                {effectiveEnvKey && !envKeyValid ? (
                  <p className="text-xs text-destructive">
                    Use letters, digits and underscores, and don&apos;t start with a digit.
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">The name the agent reads it under.</p>
                )}
              </div>
              {grantErrors.length > 0 ? (
                <div className="flex flex-col gap-1 text-xs text-destructive" role="alert">
                  {grantErrors.map((message, index) => (
                    <p key={`${index}-${message}`}>{message}</p>
                  ))}
                </div>
              ) : null}
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  disabled={!canGrant}
                  onClick={() =>
                    grantMutation.mutate({ agentIds: validSelectedAgentIds, key: effectiveEnvKey })
                  }
                >
                  {grantMutation.isPending ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
                  {selectedCount > 1 ? `Give access (${selectedCount})` : "Give access"}
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading agents…</p>
      ) : unavailable ? (
        <p className="text-sm text-muted-foreground">
          The agent list is unavailable. Manage access from each agent&apos;s settings instead.
        </p>
      ) : agentAccess.length > 0 ? (
        <ul className="flex flex-col">
          {agentAccess.map(({ agent, envKeys, apiAliases }) => (
            <li key={agent.id} className="flex items-center gap-2.5 py-1.5">
              <AgentAvatar agent={agent} size={24} />
              <span className="min-w-0 flex-1 truncate text-sm">{agent.name}</span>
              <span className="min-w-0 shrink truncate font-mono text-xs text-muted-foreground">
                {[...envKeys, ...apiAliases.map((alias) => `API · ${alias}`)].join(", ")}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="shrink-0 text-muted-foreground"
                aria-label={`Remove access for ${agent.name}`}
                disabled={revokeMutation.isPending}
                onClick={() => revokeMutation.mutate({ agentId: agent.id })}
              >
                <X />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No agent can use this secret yet.</p>
      )}
      {accessError ? (
        <p className="text-xs text-destructive" role="alert">
          {accessError}
        </p>
      ) : null}
      {!loading && !unavailable ? (
        <p className="text-xs text-muted-foreground">
          {reference.kind === "company"
            ? "An agent gets it as an environment variable when its run starts."
            : "An agent gets the value of the person it is working for when its run starts."}
        </p>
      ) : null}
    </section>
  );
}
