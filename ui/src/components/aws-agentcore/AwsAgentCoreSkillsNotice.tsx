import {
  buildAwsAgentCoreConsoleUrl,
  sanitizeAwsAgentCoreConsoleUrl,
  type AwsAgentCoreProtocol,
} from "@paperclipai/shared";
import { Cloud, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export interface AwsAgentCoreSkillsNoticeProps {
  agentCoreAgentName: string;
  runtimeArn?: string | null;
  agentCoreConsoleUrl?: string | null;
  agentCoreProtocol?: AwsAgentCoreProtocol;
}

/**
 * Shown on the Skills tab for hired AWS Bedrock AgentCore Runtime agents instead
 * of the inert Paperclip Skills assignment picker.
 */
export function AwsAgentCoreSkillsNotice({
  agentCoreAgentName,
  runtimeArn,
  agentCoreConsoleUrl,
  agentCoreProtocol = "invocations",
}: AwsAgentCoreSkillsNoticeProps) {
  const fallbackUrl = buildAwsAgentCoreConsoleUrl({ runtimeArn });
  const consoleUrl = sanitizeAwsAgentCoreConsoleUrl(
    agentCoreConsoleUrl,
    fallbackUrl,
  );

  return (
    <div
      data-testid="aws-agentcore-skills-notice"
      className="max-w-2xl space-y-4 rounded-lg border border-border bg-card p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Badge variant="secondary" className="gap-1.5">
          <Cloud className="size-3" />
          AWS AgentCore Runtime
        </Badge>
        <Button asChild size="sm" variant="outline">
          <a
            href={consoleUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="no-underline"
          >
            Open in AWS Console
            <ExternalLink className="size-3.5" />
          </a>
        </Button>
      </div>
      <div className="space-y-1.5">
        <h3 className="text-sm font-medium text-foreground">
          Skills are managed inside AWS Bedrock AgentCore
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <span className="font-mono text-foreground">{agentCoreAgentName}</span>{" "}
          runs as a custom agent runtime hosted in your AWS account. Paperclip
          skill bundles are not injected into external AgentCore containers —
          manage its capabilities and workflow code in AWS.{" "}
          {agentCoreProtocol === "a2a"
            ? "Paperclip MCP tools require the AgentCore Invocations protocol and are not available on A2A v1.0 runs."
            : "Paperclip MCP tools are included automatically when using the AgentCore Invocations protocol so it can collaborate on tasks and Record Databases."}
        </p>
      </div>
    </div>
  );
}
