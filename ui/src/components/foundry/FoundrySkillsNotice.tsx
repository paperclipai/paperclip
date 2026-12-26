import { sanitizeMicrosoftFoundryPortalUrl } from "@paperclipai/shared";
import { Cloud, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export interface FoundrySkillsNoticeProps {
  foundryAgentName: string;
  foundryPortalUrl?: string | null;
}

/**
 * Shown on the Skills tab for hired Microsoft Foundry agents instead of the
 * inert Paperclip Skills assignment picker.
 */
export function FoundrySkillsNotice({
  foundryAgentName,
  foundryPortalUrl,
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
          manage its capabilities and workflow code in Microsoft Foundry.
          Paperclip MCP tools are included automatically so it can collaborate
          on tasks and Record Databases.
        </p>
      </div>
    </div>
  );
}
