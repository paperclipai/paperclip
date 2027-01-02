import {
  sanitizeMicrosoftFoundryPortalUrl,
  type MicrosoftFoundryProtocol,
} from "@paperclipai/shared";
import { Cloud, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export interface FoundrySkillsNoticeProps {
  foundryAgentName: string;
  foundryPortalUrl?: string | null;
  foundryProtocol?: MicrosoftFoundryProtocol;
}

/**
 * Shown on the Skills tab for hired Microsoft Foundry agents instead of the
 * inert Paperclip Skills assignment picker.
 */
export function FoundrySkillsNotice({
  foundryAgentName,
  foundryPortalUrl,
  foundryProtocol = "responses",
}: FoundrySkillsNoticeProps) {
  const portalUrl = sanitizeMicrosoftFoundryPortalUrl(foundryPortalUrl);

  return (
    <div
      data-testid="foundry-skills-notice"
      className="max-w-2xl space-y-4 rounded-lg border border-border bg-card p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Badge variant="secondary" className="gap-1.5">
          <Cloud className="size-3" />
          Microsoft Foundry Hosted Agent
        </Badge>
        <Button asChild size="sm" variant="outline">
          <a
            href={portalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="no-underline"
          >
            Open in Microsoft Foundry
            <ExternalLink className="size-3.5" />
          </a>
        </Button>
      </div>
      <div className="space-y-1.5">
        <h3 className="text-sm font-medium text-foreground">
          Skills are managed inside Microsoft Foundry
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <span className="font-mono text-foreground">{foundryAgentName}</span>{" "}
          runs as a custom agent hosted in your Azure Foundry project. Paperclip
          skill bundles are not injected into external Foundry containers —
          manage its capabilities and workflow code in Microsoft Foundry.{" "}
          {foundryProtocol === "a2a"
            ? "Paperclip MCP tools require the OpenAI Responses protocol and are not available on A2A v1.0 runs."
            : "Paperclip MCP tools are included automatically when using the OpenAI Responses protocol so it can collaborate on tasks and Record Databases."}
        </p>
      </div>
    </div>
  );
}
