import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AGENT_ROLE_LABELS,
  buildAwsAgentCoreConsoleUrl,
  sanitizeAwsAgentCoreConsoleUrl,
  type Agent,
  type AwsAgentCoreDiscoveredRuntime,
  type AwsAgentCoreProtocol,
} from "@paperclipai/shared";
import {
  ArrowLeft,
  Check,
  Cloud,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Link } from "@/lib/router";
import { agentsApi } from "@/api/agents";
import { awsAgentCoreApi } from "@/api/aws-agentcore";
import { describeError } from "@/api/errors";
import { useAgentAppearanceDraft } from "@/hooks/useAgentAppearanceDraft";
import {
  awsAgentCoreConnectionsQuery,
  awsAgentCoreRuntimesQueryKey,
} from "@/lib/aws-agentcore-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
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

export interface HireFromAwsAgentCoreDialogProps {
  open: boolean;
  companyId: string;
  setupAgentId?: string;
  initialName?: string;
  appearance?: Agent["appearance"];
  onClose: () => void;
  onBack?: () => void;
  onHired: (agent: Agent) => void;
}

export function HireFromAwsAgentCoreDialog({
  open,
  companyId,
  setupAgentId,
  initialName = "",
  appearance,
  onClose,
  onBack,
  onHired,
}: HireFromAwsAgentCoreDialogProps) {
  const queryClient = useQueryClient();
  const appearanceDraft = useAgentAppearanceDraft(`${companyId}:new-agent`);

  const connectionsQuery = useQuery({
    ...awsAgentCoreConnectionsQuery(companyId),
    enabled: open && Boolean(companyId),
  });

  const existingAgentsQuery = useQuery({
    ...companyAgentsQuery(companyId),
    enabled: open && Boolean(companyId),
  });

  const connections = connectionsQuery.data?.connections ?? [];
  const connectionDisplayLabels = useMemo(() => {
    const baseCounts = new Map<string, number>();
    const baseLabels = new Map<string, string>();
    for (const conn of connections) {
      const base = `${conn.name} (${conn.region}${conn.accountId ? ` · ${conn.accountId}` : ""}${!conn.enabled ? " · Needs reconnect" : ""})`;
      baseLabels.set(conn.id, base);
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    const labels = new Map<string, string>();
    for (const conn of connections) {
      const base = baseLabels.get(conn.id)!;
      if ((baseCounts.get(base) ?? 0) > 1) {
        const nextIndex = (seen.get(base) ?? 0) + 1;
        seen.set(base, nextIndex);
        labels.set(conn.id, `${base} #${nextIndex}`);
      } else {
        labels.set(conn.id, base);
      }
    }
    return labels;
  }, [connections]);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string>("");

  useEffect(() => {
    if (!selectedConnectionId && connections.length > 0) {
      const preferred = connections.find((c) => c.enabled) ?? connections[0]!;
      setSelectedConnectionId(preferred.id);
    }
  }, [connections, selectedConnectionId]);

  const activeConnection = useMemo(
    () => connections.find((c) => c.id === selectedConnectionId) ?? null,
    [connections, selectedConnectionId],
  );

  const runtimesDiscoveryQuery = useQuery({
    queryKey: awsAgentCoreRuntimesQueryKey(companyId, selectedConnectionId),
    queryFn: ({ signal }) =>
      awsAgentCoreApi.listRuntimes(companyId, selectedConnectionId, {
        signal,
      }),
    enabled: open && Boolean(companyId) && Boolean(selectedConnectionId),
  });

  const discoveredRuntimes = runtimesDiscoveryQuery.data?.runtimes ?? [];

  const [selectedRuntime, setSelectedRuntime] =
    useState<AwsAgentCoreDiscoveredRuntime | null>(null);
  const [agentName, setAgentName] = useState(initialName);
  const [capabilities, setCapabilities] = useState("");
  const [role, setRole] = useState<string>("engineer");
  const [reportsTo, setReportsTo] = useState<string>("");
  const [protocol, setProtocol] = useState<AwsAgentCoreProtocol>("invocations");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const selectDiscoveredRuntime = (item: AwsAgentCoreDiscoveredRuntime) => {
    setSelectedRuntime(item);
    if (!initialName.trim() || !agentName.trim()) {
      setAgentName(initialName.trim() || item.displayName || item.name);
    }
    const skillText =
      item.skills.length > 0 ? `Skills: ${item.skills.join(", ")}` : "";
    const combinedCapabilities = [item.description, skillText]
      .filter((s) => s.trim().length > 0)
      .join("\n\n");
    setCapabilities(combinedCapabilities);
    const defaultProto: AwsAgentCoreProtocol =
      item.protocols.length === 0 || item.protocols.includes("invocations")
        ? "invocations"
        : "a2a";
    setProtocol(defaultProto);
    setSubmitError(null);
  };

  useEffect(() => {
    setSelectedRuntime(null);
  }, [selectedConnectionId]);

  const hireMutation = useMutation({
    mutationFn: async () => {
      if (!activeConnection || !selectedRuntime) {
        throw new Error("Select an AWS Bedrock AgentCore runtime to hire.");
      }
      if (
        selectedRuntime.protocols.length > 0 &&
        !selectedRuntime.protocols.includes(protocol)
      ) {
        throw new Error(
          `Selected runtime does not support the "${protocol}" wire protocol.`,
        );
      }
      const trimmedName =
        agentName.trim() || selectedRuntime.displayName || selectedRuntime.name;
      const consoleUrl = sanitizeAwsAgentCoreConsoleUrl(
        selectedRuntime.consoleUrl,
        buildAwsAgentCoreConsoleUrl({
          region: activeConnection.region,
          runtimeArn: selectedRuntime.runtimeArn,
        }),
      );

      const setupDraftAgent = setupAgentId
        ? (existingAgentsQuery.data ?? []).find((a) => a.id === setupAgentId) ??
          null
        : null;
      const resolvedAppearance =
        appearance ?? setupDraftAgent?.appearance ?? appearanceDraft.appearance;

      return agentsApi.hire(companyId, {
        ...(setupAgentId ? { setupAgentId } : {}),
        ...(resolvedAppearance ? { appearance: resolvedAppearance } : {}),
        name: trimmedName,
        role,
        ...(reportsTo ? { reportsTo } : {}),
        ...(capabilities.trim() ? { capabilities: capabilities.trim() } : {}),
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "aws_agentcore",
          agentCoreMode: "runtime",
          connectionId: activeConnection.id,
          runtimeArn: selectedRuntime.runtimeArn,
          agentCoreAgentName: selectedRuntime.name,
          ...(selectedRuntime.qualifier
            ? { agentCoreQualifier: selectedRuntime.qualifier }
            : {}),
          agentCoreProtocol: protocol,
          enablePaperclipMcp: protocol === "invocations",
          agentCoreConsoleUrl: consoleUrl,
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
      appearanceDraft.clear();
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
        (a) =>
          a.id !== setupAgentId &&
          a.status !== "terminated" &&
          a.status !== "pending_approval",
      ),
    [existingAgentsQuery.data, setupAgentId],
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
                Hire from AWS AgentCore
              </DialogTitle>
            </div>
            <DialogDescription className="text-xs text-muted-foreground">
              Add a deployed AWS Bedrock AgentCore Runtime (Strands, LangGraph, or custom container) directly into your Paperclip org chart.
            </DialogDescription>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
          {connectionsQuery.data === undefined && connectionsQuery.isPending ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Loading AWS Bedrock &amp; AgentCore connections…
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
                  No AWS Bedrock &amp; AgentCore account connected yet
                </p>
                <p className="text-xs text-muted-foreground">
                  Connect your AWS account via Workload Identity OIDC or IAM credentials in Apps &amp; Connections first, then return here to hire any deployed AgentCore Runtime.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild size="sm" variant="outline" onClick={onClose}>
                  <Link to="/apps" className="no-underline">
                    Connect AWS Bedrock &amp; AgentCore
                    <ExternalLink className="size-3.5" />
                  </Link>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={connectionsQuery.isFetching}
                  onClick={() => void connectionsQuery.refetch()}
                >
                  <RefreshCw
                    className={cn(
                      "size-3.5",
                      connectionsQuery.isFetching && "animate-spin",
                    )}
                  />
                  Refresh
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="aws-agentcore-connection-select"
                    className="text-xs font-medium text-foreground"
                  >
                    AWS Bedrock &amp; AgentCore connection
                  </label>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={
                      connectionsQuery.isFetching ||
                      runtimesDiscoveryQuery.isFetching
                    }
                    onClick={() =>
                      void Promise.all([
                        connectionsQuery.refetch(),
                        runtimesDiscoveryQuery.refetch(),
                      ])
                    }
                  >
                    <RefreshCw
                      className={cn(
                        "size-3",
                        (connectionsQuery.isFetching ||
                          runtimesDiscoveryQuery.isFetching) &&
                          "animate-spin",
                      )}
                    />
                    Refresh
                  </Button>
                </div>
                <Select
                  value={selectedConnectionId}
                  onValueChange={setSelectedConnectionId}
                >
                  <SelectTrigger id="aws-agentcore-connection-select" className="w-full min-w-0">
                    <SelectValue placeholder="Select an AWS connection…" />
                  </SelectTrigger>
                  <SelectContent>
                    {connections.map((conn) => (
                      <SelectItem key={conn.id} value={conn.id}>
                        {connectionDisplayLabels.get(conn.id) ??
                          `${conn.name} (${conn.region})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <span className="text-xs font-medium text-foreground">
                  Deployed AgentCore Runtimes
                </span>
                {runtimesDiscoveryQuery.data === undefined && runtimesDiscoveryQuery.isPending ? (
                  <div className="flex items-center gap-2 rounded-lg border border-border px-4 py-6 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" />
                    Discovering deployed AgentCore runtimes in {activeConnection?.region}…
                  </div>
                ) : runtimesDiscoveryQuery.data === undefined && runtimesDiscoveryQuery.error ? (
                  <div
                    role="alert"
                    className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
                  >
                    {describeError(runtimesDiscoveryQuery.error).body}
                  </div>
                ) : discoveredRuntimes.length === 0 ? (
                  <div className="rounded-lg border border-border bg-muted/30 px-4 py-5 text-xs text-muted-foreground">
                    No AgentCore runtimes were returned in{" "}
                    <span className="font-mono">{activeConnection?.region}</span>.
                    Deploy an AgentCore Runtime in AWS and click Refresh.
                  </div>
                ) : (
                  <div
                    role="radiogroup"
                    aria-label="Deployed AWS Bedrock AgentCore runtimes"
                    className="flex min-w-0 flex-col gap-2"
                  >
                    {discoveredRuntimes.map((item) => {
                      const isSelected = selectedRuntime?.runtimeArn === item.runtimeArn;
                      return (
                        <button
                          key={item.runtimeArn}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          onClick={() => selectDiscoveredRuntime(item)}
                          className={cn(
                            "flex w-full min-w-0 flex-col gap-1.5 overflow-hidden rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {item.runtimeArn}
                          </p>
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

              {selectedRuntime && (
                <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label
                        htmlFor="aws-agentcore-hire-name"
                        className="text-xs font-medium text-foreground"
                      >
                        Agent name
                      </label>
                      <Input
                        id="aws-agentcore-hire-name"
                        value={agentName}
                        onChange={(e) => setAgentName(e.target.value)}
                        placeholder={selectedRuntime.displayName}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor="aws-agentcore-hire-role"
                        className="text-xs font-medium text-foreground"
                      >
                        Role
                      </label>
                      <Select value={role} onValueChange={setRole}>
                        <SelectTrigger id="aws-agentcore-hire-role" className="w-full min-w-0">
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
                        htmlFor="aws-agentcore-hire-reports-to"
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
                        <SelectTrigger id="aws-agentcore-hire-reports-to" className="w-full min-w-0">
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
                        htmlFor="aws-agentcore-hire-protocol"
                        className="text-xs font-medium text-foreground"
                      >
                        Wire protocol
                      </label>
                      <Select
                        value={protocol}
                        onValueChange={(val) => {
                          setProtocol(val as AwsAgentCoreProtocol);
                        }}
                      >
                        <SelectTrigger id="aws-agentcore-hire-protocol" className="w-full min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {(selectedRuntime.protocols.length === 0 ||
                            (!selectedRuntime.protocols.includes("invocations") &&
                              !selectedRuntime.protocols.includes("a2a")) ||
                            selectedRuntime.protocols.includes("invocations")) && (
                            <SelectItem value="invocations">
                              AgentCore Invocations (SSE streaming)
                            </SelectItem>
                          )}
                          {(selectedRuntime.protocols.length === 0 ||
                            (!selectedRuntime.protocols.includes("invocations") &&
                              !selectedRuntime.protocols.includes("a2a")) ||
                            selectedRuntime.protocols.includes("a2a")) && (
                            <SelectItem value="a2a">
                              A2A v1.0 (Agent-to-Agent)
                            </SelectItem>
                          )}
                        </SelectContent>
                      </Select>
                    </div>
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
              !selectedRuntime ||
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
