import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AGENT_ROLE_LABELS,
  buildMicrosoftFoundryPortalUrl,
  sanitizeMicrosoftFoundryPortalUrl,
  type Agent,
  type MicrosoftFoundryDiscoveredAgent,
  type MicrosoftFoundryProtocol,
} from "@paperclipai/shared";
import {
  ArrowLeft,
  Check,
  Cloud,
  ExternalLink,
  Loader2,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { Link } from "@/lib/router";
import { agentsApi } from "@/api/agents";
import { microsoftFoundryApi } from "@/api/microsoft-foundry";
import { describeError } from "@/api/errors";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { microsoftFoundryConnectionsQuery } from "@/lib/microsoft-foundry-query";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

const NO_MANAGER_VALUE = "__none__";

const HIRE_ROLES = [
  "engineer",
  "researcher",
  "pm",
  "qa",
  "devops",
  "designer",
  "general",
] as const;

export interface HireFromFoundryDialogProps {
  open: boolean;
  companyId: string;
  onClose: () => void;
  onBack?: () => void;
  onHired: (agent: Agent) => void;
}

export function HireFromFoundryDialog({
  open,
  companyId,
  onClose,
  onBack,
  onHired,
}: HireFromFoundryDialogProps) {
  const queryClient = useQueryClient();

  const connectionsQuery = useQuery({
    ...microsoftFoundryConnectionsQuery(companyId),
    enabled: open && Boolean(companyId),
  });

  const existingAgentsQuery = useQuery({
    ...companyAgentsQuery(companyId),
    enabled: open && Boolean(companyId),
  });

  const connections = connectionsQuery.data?.connections ?? [];
  const connectionLabelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const conn of connections) {
      const key = `${conn.name}::${conn.projectName}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [connections]);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string>("");

  useEffect(() => {
    if (!selectedConnectionId && connections.length > 0) {
      setSelectedConnectionId(connections[0]!.id);
    }
  }, [connections, selectedConnectionId]);

  const activeConnection = useMemo(
    () => connections.find((c) => c.id === selectedConnectionId) ?? null,
    [connections, selectedConnectionId],
  );

  const agentsDiscoveryQuery = useQuery({
    queryKey: [
      "microsoft-foundry",
      "agents",
      companyId,
      selectedConnectionId,
    ],
    queryFn: ({ signal }) =>
      microsoftFoundryApi.listAgents(companyId, selectedConnectionId, {
        signal,
      }),
    enabled: open && Boolean(companyId) && Boolean(selectedConnectionId),
  });

  const discoveredAgents = agentsDiscoveryQuery.data?.agents ?? [];

  const [selectedFoundryAgent, setSelectedFoundryAgent] =
    useState<MicrosoftFoundryDiscoveredAgent | null>(null);
  const [agentName, setAgentName] = useState("");
  const [capabilities, setCapabilities] = useState("");
  const [role, setRole] = useState<string>("engineer");
  const [reportsTo, setReportsTo] = useState<string>("");
  const [protocol, setProtocol] = useState<MicrosoftFoundryProtocol>("responses");
  const [enablePaperclipMcp, setEnablePaperclipMcp] = useState(true);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const selectDiscoveredAgent = (item: MicrosoftFoundryDiscoveredAgent) => {
    setSelectedFoundryAgent(item);
    setAgentName(item.displayName || item.name);
    const skillText =
      item.skills.length > 0 ? `Skills: ${item.skills.join(", ")}` : "";
    const combinedCapabilities = [item.description, skillText]
      .filter((s) => s.trim().length > 0)
      .join("\n\n");
    setCapabilities(combinedCapabilities);
    const defaultProto = item.protocols.includes("responses") ? "responses" : "a2a";
    setProtocol(defaultProto);
    if (defaultProto === "a2a") {
      setEnablePaperclipMcp(false);
    }
    setSubmitError(null);
  };

  useEffect(() => {
    setSelectedFoundryAgent(null);
  }, [selectedConnectionId]);

  const hireMutation = useMutation({
    mutationFn: async () => {
      if (!activeConnection || !selectedFoundryAgent) {
        throw new Error("Select a Microsoft Foundry agent to hire.");
      }
      const trimmedName = agentName.trim() || selectedFoundryAgent.displayName;
      const portalUrl = sanitizeMicrosoftFoundryPortalUrl(
        selectedFoundryAgent.portalUrl,
        buildMicrosoftFoundryPortalUrl({
          projectEndpoint: activeConnection.projectEndpoint,
          agentName: selectedFoundryAgent.name,
        }),
      );

      return agentsApi.hire(companyId, {
        name: trimmedName,
        role,
        ...(reportsTo ? { reportsTo } : {}),
        ...(capabilities.trim() ? { capabilities: capabilities.trim() } : {}),
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "azure_foundry",
          connectionId: activeConnection.id,
          foundryAgentName: selectedFoundryAgent.name,
          ...(selectedFoundryAgent.activeVersion
            ? { foundryAgentVersion: selectedFoundryAgent.activeVersion }
            : {}),
          foundryProtocol: protocol,
          enablePaperclipMcp: protocol === "responses" ? enablePaperclipMcp : false,
          foundryPortalUrl: portalUrl,
          maxEstimatedSessionCostUsd: 5,
        },
        runtimeConfig: {
          heartbeat: {
            enabled: false,
          },
        },
      });
    },
    onSuccess: async (hired) => {
      queryClient.setQueryData(
        queryKeys.agents.detail(hired.agent.id),
        hired.agent,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.agents.list(companyId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.approvals.list(companyId),
        }),
      ]);
      onHired(hired.agent);
    },
    onError: (err) => {
      setSubmitError(describeError(err).body);
    },
  });

  const activeManagers = useMemo(
    () =>
      (existingAgentsQuery.data ?? []).filter(
        (a) => a.status !== "terminated" && a.status !== "pending_approval",
      ),
    [existingAgentsQuery.data],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-(--sz-640px)">
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Cloud className="size-4 text-muted-foreground" />
              <DialogTitle className="text-lg font-semibold tracking-tight">
                Hire from Microsoft Foundry
              </DialogTitle>
            </div>
            <DialogDescription className="text-xs text-muted-foreground">
              Add a custom agent deployed in your Azure Foundry project directly
              into your Paperclip org chart.
            </DialogDescription>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
          {connectionsQuery.data === undefined && connectionsQuery.isPending ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Loading Microsoft Foundry connections…
            </div>
          ) : connectionsQuery.data === undefined && connectionsQuery.error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
            >
              {describeError(connectionsQuery.error).body}
            </div>
          ) : connections.length === 0 ? (
            <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-muted/30 p-5">
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  No Microsoft Foundry project connected yet
                </p>
                <p className="text-xs text-muted-foreground">
                  Connect your Azure Foundry project in Apps &amp; Connections
                  first, then return here to hire any hosted agent in two
                  clicks.
                </p>
              </div>
              <Button asChild size="sm" variant="outline" onClick={onClose}>
                <Link to="/apps" className="no-underline">
                  Connect Microsoft Foundry
                  <ExternalLink className="size-3.5" />
                </Link>
              </Button>
            </div>
          ) : (
            <>
              {/* Step 1: Select Foundry Project Connection */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="foundry-project-select"
                    className="text-xs font-medium text-foreground"
                  >
                    Microsoft Foundry project
                  </label>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={agentsDiscoveryQuery.isFetching}
                    onClick={() => void agentsDiscoveryQuery.refetch()}
                  >
                    <RefreshCw
                      className={cn(
                        "size-3",
                        agentsDiscoveryQuery.isFetching && "animate-spin",
                      )}
                    />
                    Refresh
                  </Button>
                </div>
                <Select
                  value={selectedConnectionId}
                  onValueChange={setSelectedConnectionId}
                >
                  <SelectTrigger id="foundry-project-select" className="w-full min-w-0">
                    <SelectValue placeholder="Select a Microsoft Foundry project…" />
                  </SelectTrigger>
                  <SelectContent>
                    {connections.map((conn) => {
                      const isDup =
                        (connectionLabelCounts.get(`${conn.name}::${conn.projectName}`) ?? 0) > 1;
                      return (
                        <SelectItem key={conn.id} value={conn.id}>
                          {conn.name} ({conn.projectName}
                          {isDup ? ` · ${conn.id.slice(0, 6)}` : ""})
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>

              {/* Step 2: Pick a deployed Foundry Hosted Agent */}
              <div className="space-y-2">
                <span className="text-xs font-medium text-foreground">
                  Deployed Foundry agents
                </span>
                {agentsDiscoveryQuery.data === undefined && agentsDiscoveryQuery.isPending ? (
                  <div className="flex items-center gap-2 rounded-lg border border-border px-4 py-6 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" />
                    Discovering deployed agents in {activeConnection?.projectName}…
                  </div>
                ) : agentsDiscoveryQuery.data === undefined && agentsDiscoveryQuery.error ? (
                  <div
                    role="alert"
                    className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
                  >
                    {describeError(agentsDiscoveryQuery.error).body}
                  </div>
                ) : discoveredAgents.length === 0 ? (
                  <div className="rounded-lg border border-border bg-muted/30 px-4 py-5 text-xs text-muted-foreground">
                    No agents were returned by{" "}
                    <span className="font-mono">{activeConnection?.projectName}</span>.
                    Deploy a Hosted Agent in Microsoft Foundry and click Refresh.
                  </div>
                ) : (
                  <div
                    role="radiogroup"
                    aria-label="Deployed Microsoft Foundry agents"
                    className="grid gap-2"
                  >
                    {discoveredAgents.map((item) => {
                      const isSelected = selectedFoundryAgent?.name === item.name;
                      return (
                        <button
                          key={item.name}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          onClick={() => selectDiscoveredAgent(item)}
                          className={cn(
                            "flex w-full flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            isSelected
                              ? "border-foreground/50 bg-accent"
                              : "border-border bg-card hover:bg-accent/40",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="truncate text-sm font-medium text-foreground">
                                {item.displayName}
                              </span>
                              {item.activeVersion && (
                                <Badge variant="secondary" className="text-xs">
                                  v{item.activeVersion}
                                </Badge>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {item.protocols.map((proto) => (
                                <Badge
                                  key={proto}
                                  variant="outline"
                                  className="text-xs uppercase"
                                >
                                  {proto}
                                </Badge>
                              ))}
                              {isSelected && (
                                <Check className="size-4 text-foreground" />
                              )}
                            </div>
                          </div>
                          {item.description && (
                            <p className="line-clamp-2 text-xs text-muted-foreground">
                              {item.description}
                            </p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Org & Wire Protocol Config once an agent is picked */}
              {selectedFoundryAgent && (
                <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label
                        htmlFor="foundry-hire-name"
                        className="text-xs font-medium text-foreground"
                      >
                        Agent name
                      </label>
                      <Input
                        id="foundry-hire-name"
                        value={agentName}
                        onChange={(e) => setAgentName(e.target.value)}
                        placeholder={selectedFoundryAgent.displayName}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor="foundry-hire-role"
                        className="text-xs font-medium text-foreground"
                      >
                        Role
                      </label>
                      <Select value={role} onValueChange={setRole}>
                        <SelectTrigger id="foundry-hire-role" className="w-full min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {HIRE_ROLES.map((r) => (
                            <SelectItem key={r} value={r}>
                              {(AGENT_ROLE_LABELS as Record<string, string>)[r] ?? r}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor="foundry-hire-reports-to"
                        className="text-xs font-medium text-foreground"
                      >
                        Reports to
                      </label>
                      <Select
                        value={reportsTo || NO_MANAGER_VALUE}
                        onValueChange={(val) =>
                          setReportsTo(val === NO_MANAGER_VALUE ? "" : val)
                        }
                      >
                        <SelectTrigger id="foundry-hire-reports-to" className="w-full min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_MANAGER_VALUE}>
                            No manager (top-level)
                          </SelectItem>
                          {activeManagers.map((mgr) => (
                            <SelectItem key={mgr.id} value={mgr.id}>
                              {mgr.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor="foundry-hire-protocol"
                        className="text-xs font-medium text-foreground"
                      >
                        Wire protocol
                      </label>
                      <Select
                        value={protocol}
                        onValueChange={(val) => {
                          const nextProto = val as MicrosoftFoundryProtocol;
                          setProtocol(nextProto);
                          if (nextProto === "a2a") {
                            setEnablePaperclipMcp(false);
                          }
                        }}
                      >
                        <SelectTrigger id="foundry-hire-protocol" className="w-full min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="responses">
                            OpenAI Responses (SSE streaming)
                          </SelectItem>
                          <SelectItem value="a2a">A2A v1.0 (Agent-to-Agent)</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="flex items-start justify-between gap-4 rounded-md border border-border bg-card px-3 py-2.5">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <Wrench className="size-3.5 text-muted-foreground" />
                        Enable Paperclip MCP Tools
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {protocol === "a2a"
                          ? "Paperclip MCP tools require the Responses protocol."
                          : "Mints a run-scoped MCP endpoint so this Foundry agent can comment on tasks, create subtasks, update status, and query company Record Databases."}
                      </p>
                    </div>
                    <ToggleSwitch
                      aria-label="Enable Paperclip MCP Tools"
                      disabled={protocol === "a2a"}
                      checked={protocol === "responses" && enablePaperclipMcp}
                      onCheckedChange={setEnablePaperclipMcp}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {submitError && (
            <p role="alert" className="text-xs text-destructive">
              {submitError}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border px-6 py-4">
          <Button
            type="button"
            variant="ghost"
            onClick={onBack ?? onClose}
            disabled={hireMutation.isPending}
          >
            {onBack ? (
              <>
                <ArrowLeft className="size-4" />
                Back
              </>
            ) : (
              "Cancel"
            )}
          </Button>
          <Button
            type="button"
            disabled={
              !selectedFoundryAgent ||
              !activeConnection ||
              hireMutation.isPending
            }
            onClick={() => hireMutation.mutate()}
          >
            {hireMutation.isPending ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                Hiring…
              </>
            ) : (
              "Hire agent"
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
