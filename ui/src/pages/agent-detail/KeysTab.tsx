import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Eye, EyeOff, Key, Plus } from "lucide-react";
import { agentsApi, type AgentKey } from "../../api/agents";
import { describeError } from "../../api/errors";
import { useToastActions } from "../../context/ToastContext";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { copyTextToClipboard } from "../../lib/clipboard";
import { queryKeys } from "../../lib/queryKeys";
import { Link } from "@/lib/router";
import { uiStyle } from "@/lib/ui-refresh";
import { cn, formatDate } from "../../lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type KeyCreationBlockReason = "setup" | "pending_approval" | "terminated";

export interface AgentKeyLifecycleInput {
  status: string;
  pauseReason?: string | null;
  lifecycleState?: string | null;
  lifecycleHolds?: readonly string[] | null;
}

const TERMINAL_LIFECYCLE_STATES = new Set([
  "terminating",
  "cleaning_up",
  "terminated",
  "rejected",
]);

export function keyCreationBlockReasonFor(
  agent: AgentKeyLifecycleInput,
): KeyCreationBlockReason | null {
  const isTerminalLifecycle =
    agent.status === "terminated" ||
    (agent.lifecycleState != null && TERMINAL_LIFECYCLE_STATES.has(agent.lifecycleState));
  const hasSetupHold =
    agent.lifecycleHolds?.includes("setup") || agent.pauseReason === "setup";

  if (hasSetupHold && !isTerminalLifecycle) {
    return "setup";
  }
  if (agent.status === "pending_approval") {
    return "pending_approval";
  }
  if (agent.status === "terminated") {
    return "terminated";
  }
  return null;
}

export interface KeysTabProps {
  agentId: string;
  companyId?: string;
  keyCreationBlockReason?: KeyCreationBlockReason | null;
  setupHref?: string;
}

const KEY_CREATION_BLOCK_COPY: Record<KeyCreationBlockReason, string> = {
  setup: "Finish agent setup before creating keys. Configure the agent's harness settings and finish setup first.",
  pending_approval: "This agent is awaiting approval. Approve the agent before creating API keys.",
  terminated: "API keys cannot be created for a terminated agent.",
};

function KeyActionErrorAlert({
  error,
  action,
  className,
}: {
  error: unknown;
  action: string;
  className?: string;
}) {
  if (!error) return null;
  return (
    <div
      role="alert"
      className={cn(
        "rounded-md border px-3 py-2 text-xs",
        uiStyle(
          "border-destructive/40 bg-destructive/5 text-destructive",
          "border-destructive/30 bg-danger-surface text-destructive",
        ),
        className,
      )}
    >
      {describeError(error, { action }).body}
    </div>
  );
}

export function KeysTab(props: KeysTabProps) {
  return <KeysTabBody key={props.agentId} {...props} />;
}

function KeysTabBody({
  agentId,
  companyId,
  keyCreationBlockReason = null,
  setupHref,
}: KeysTabProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [newKeyName, setNewKeyName] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [tokenVisible, setTokenVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const keyCreationBlockedMessage = keyCreationBlockReason
    ? KEY_CREATION_BLOCK_COPY[keyCreationBlockReason]
    : null;
  const keyCreationBlocked = keyCreationBlockedMessage !== null;

  const { data: keys, isLoading } = useQuery({
    queryKey: queryKeys.agents.keys(agentId),
    queryFn: () => agentsApi.listKeys(agentId, companyId),
  });

  const createKey = useMutation({
    mutationFn: () => agentsApi.createKey(agentId, newKeyName.trim() || "Default", companyId),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.keys(agentId) });
      if (!mountedRef.current) return;
      setNewToken(data.token);
      setTokenVisible(true);
      setNewKeyName("");
    },
    onError: (err) => {
      if (!mountedRef.current) return;
      const { title, body } = describeError(err, { action: "create an API key" });
      pushToast({ title, body, tone: "error" });
    },
  });

  const revokeKey = useMutation({
    mutationFn: (keyId: string) => agentsApi.revokeKey(agentId, keyId, companyId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.keys(agentId) });
    },
    onError: (err) => {
      if (!mountedRef.current) return;
      const { title, body } = describeError(err, { action: "revoke the API key" });
      pushToast({ title, body, tone: "error" });
    },
  });

  function copyToken() {
    if (!newToken) return;
    void copyTextToClipboard(newToken)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {
        pushToast({ title: "Copy failed", body: "Clipboard access is unavailable.", tone: "error" });
      });
  }

  const activeKeys = (keys ?? []).filter((k: AgentKey) => !k.revokedAt);
  const revokedKeys = (keys ?? []).filter((k: AgentKey) => k.revokedAt);

  return (
    <div className="space-y-6">
      {/* New token banner */}
      {newToken && (
        <div className={`border ${uiStyle("border-yellow-300 dark:border-yellow-600/40 bg-yellow-50 dark:bg-yellow-500/5", "border-warning/30 bg-warning-surface")} rounded-lg p-4 space-y-2`}>
          <p className={uiStyle("text-sm font-medium text-yellow-700 dark:text-yellow-400", "text-sm font-medium text-warning")}>
            API key created — copy it now, it will not be shown again.
          </p>
          <div className="flex items-center gap-2">
            <code className={cn(uiStyle("flex-1 bg-neutral-100 dark:bg-neutral-950 rounded px-3 py-1.5 text-xs font-mono text-green-700 dark:text-green-300 truncate", "flex-1 bg-muted rounded px-3 py-1.5 text-xs font-mono text-success truncate"), ANALYTICS_NO_CAPTURE_CLASS)}>
              {tokenVisible ? newToken : newToken.replace(/./g, "•")}
            </code>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setTokenVisible((v) => !v)}
              title={tokenVisible ? "Hide" : "Show"}
            >
              {tokenVisible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={copyToken}
              title="Copy"
            >
              <Copy className="h-3.5 w-3.5" />
            </Button>
            {copied && <span className={uiStyle("text-xs text-green-400", "text-xs text-success")}>Copied!</span>}
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground text-xs"
            onClick={() => setNewToken(null)}
          >
            Dismiss
          </Button>
        </div>
      )}

      {/* Create new key */}
      <div className="border border-border rounded-lg p-4 space-y-3">
        <h3 className="text-xs font-medium text-muted-foreground flex items-center gap-2">
          <Key className="h-3.5 w-3.5" />
          Create API Key
        </h3>
        <p className="text-xs text-muted-foreground">
          API keys allow this agent to authenticate calls to the Paperclip server.
        </p>
        {keyCreationBlockedMessage && (
          <div className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs ${uiStyle("border-amber-300/60 bg-amber-50 text-amber-900 dark:border-amber-400/40 dark:bg-amber-950/30 dark:text-amber-200", "border-warning/30 bg-warning-surface text-warning")}`}>
            <span>{keyCreationBlockedMessage}</span>
            {keyCreationBlockReason === "setup" && setupHref && (
              <Button variant="outline" size="sm" asChild>
                <Link to={setupHref}>Configure harness</Link>
              </Button>
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <Input
            placeholder="Key name (e.g. production)"
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            className="h-8 text-sm"
            disabled={keyCreationBlocked || createKey.isPending}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !keyCreationBlocked && !createKey.isPending) {
                createKey.mutate();
              }
            }}
          />
          <Button
            size="sm"
            onClick={() => {
              if (!keyCreationBlocked && !createKey.isPending) {
                createKey.mutate();
              }
            }}
            disabled={keyCreationBlocked || createKey.isPending}
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            Create
          </Button>
        </div>
        <KeyActionErrorAlert error={createKey.error} action="create an API key" />
      </div>

      {/* Active keys */}
      {isLoading && <p className="text-sm text-muted-foreground">Loading keys...</p>}

      {!isLoading && activeKeys.length === 0 && !newToken && (
        <p className="text-sm text-muted-foreground">No active API keys.</p>
      )}

      {activeKeys.length > 0 && (
        <div>
          <h3 className="text-xs font-medium text-muted-foreground mb-2">
            Active Keys
          </h3>
          <KeyActionErrorAlert error={revokeKey.error} action="revoke the API key" className="mb-2" />
          <div className="border border-border rounded-lg divide-y divide-border">
            {activeKeys.map((key: AgentKey) => (
              <div key={key.id} className="flex items-center justify-between px-4 py-2.5">
                <div>
                  <span className="text-sm font-medium">{key.name}</span>
                  <span className="text-xs text-muted-foreground ml-3">
                    Created {formatDate(key.createdAt)}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive text-xs"
                  onClick={() => revokeKey.mutate(key.id)}
                  disabled={revokeKey.isPending}
                >
                  Revoke
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Revoked keys */}
      {revokedKeys.length > 0 && (
        <div>
          <h3 className="text-xs font-medium text-muted-foreground mb-2">
            Revoked Keys
          </h3>
          <div className="border border-border rounded-lg divide-y divide-border opacity-50">
            {revokedKeys.map((key: AgentKey) => (
              <div key={key.id} className="flex items-center justify-between px-4 py-2.5">
                <div>
                  <span className="text-sm line-through">{key.name}</span>
                  <span className="text-xs text-muted-foreground ml-3">
                    Revoked {key.revokedAt ? formatDate(key.revokedAt) : ""}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
