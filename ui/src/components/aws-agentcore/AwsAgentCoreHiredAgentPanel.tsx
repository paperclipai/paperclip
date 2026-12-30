import {
  buildAwsAgentCoreConsoleUrl,
  sanitizeAwsAgentCoreConsoleUrl,
  type AwsAgentCoreProtocol,
} from "@paperclipai/shared";
import { Cloud, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface AwsAgentCoreHiredAgentPanelProps {
  agentCoreAgentName: string;
  runtimeArn: string;
  agentCoreQualifier: string | null;
  agentCoreProtocol: AwsAgentCoreProtocol;
  maxEstimatedSessionCostUsd: number;
  companyContextInstructions: string;
  agentCoreConsoleUrl: string | null;
  onChangeProtocol: (protocol: AwsAgentCoreProtocol) => void;
  onChangeMaxSessionCostUsd: (usd: number) => void;
  onChangeCompanyContextInstructions: (text: string) => void;
}

/**
 * Honest settings surface for custom agents hired from AWS Bedrock AgentCore.
 * Replaces inert Paperclip Model / Harness pickers with the controls that
 * actually apply to a remote AgentCore Runtime container.
 */
export function AwsAgentCoreHiredAgentPanel({
  agentCoreAgentName,
  runtimeArn,
  agentCoreQualifier,
  agentCoreProtocol,
  maxEstimatedSessionCostUsd,
  companyContextInstructions,
  agentCoreConsoleUrl,
  onChangeProtocol,
  onChangeMaxSessionCostUsd,
  onChangeCompanyContextInstructions,
}: AwsAgentCoreHiredAgentPanelProps) {
  const fallbackConsoleUrl = buildAwsAgentCoreConsoleUrl({
    runtimeArn,
  });
  const resolvedConsoleUrl = sanitizeAwsAgentCoreConsoleUrl(
    agentCoreConsoleUrl,
    fallbackConsoleUrl,
  );

  return (
    <div
      data-testid="aws-agentcore-hired-agent-panel"
      className="space-y-4 rounded-lg border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="gap-1.5">
              <Cloud className="size-3" />
              AWS AgentCore Runtime
            </Badge>
            {agentCoreQualifier && (
              <Badge variant="outline" className="font-mono text-xs">
                {agentCoreQualifier}
              </Badge>
            )}
            <Badge variant="outline" className="text-xs uppercase">
              {agentCoreProtocol}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            Model selection and runtime code are owned by{" "}
            <span className="font-mono text-foreground">{agentCoreAgentName}</span>{" "}
            in AWS Bedrock AgentCore. Paperclip manages org role, tasks, budgets,
            company context, and Paperclip MCP tools.
          </p>
          {runtimeArn && (
            <p className="font-mono text-xs text-muted-foreground break-all">
              {runtimeArn}
            </p>
          )}
        </div>

        <Button asChild size="sm" variant="outline">
          <a
            href={resolvedConsoleUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="no-underline"
          >
            Open in AWS Console
            <ExternalLink className="size-3.5" />
          </a>
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <label
            htmlFor="aws-agentcore-settings-protocol"
            className="text-xs font-medium text-foreground"
          >
            Wire protocol
          </label>
          <Select
            value={agentCoreProtocol}
            onValueChange={(val) => {
              onChangeProtocol(val as AwsAgentCoreProtocol);
            }}
          >
            <SelectTrigger id="aws-agentcore-settings-protocol" className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="invocations">
                AgentCore Invocations (SSE streaming)
              </SelectItem>
              <SelectItem value="a2a">A2A v1.0 (Agent-to-Agent)</SelectItem>
            </SelectContent>
          </Select>
          {agentCoreProtocol === "a2a" && (
            <p className="text-xs text-muted-foreground">
              Paperclip MCP tools require the AgentCore Invocations protocol and are
              not available on A2A v1.0 runs.
            </p>
          )}
        </div>

        <div className="min-w-0 space-y-1">
          <label
            htmlFor="aws-agentcore-settings-budget"
            className="text-xs font-medium text-foreground"
          >
            Estimated session spend ceiling (USD)
          </label>
          <Input
            id="aws-agentcore-settings-budget"
            type="number"
            min={0.1}
            max={10000}
            step={0.5}
            value={maxEstimatedSessionCostUsd}
            onChange={(e) => {
              const parsed = Number(e.target.value);
              if (Number.isFinite(parsed) && parsed > 0) {
                onChangeMaxSessionCostUsd(parsed);
              }
            }}
          />
        </div>
      </div>

      <div className="space-y-1">
        <label
          htmlFor="aws-agentcore-settings-context"
          className="text-xs font-medium text-foreground"
        >
          Company context instructions
        </label>
        <textarea
          id="aws-agentcore-settings-context"
          rows={3}
          value={companyContextInstructions}
          onChange={(e) => onChangeCompanyContextInstructions(e.target.value)}
          placeholder="Optional company-specific policies or context prepended to Paperclip-initiated turns."
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
    </div>
  );
}
