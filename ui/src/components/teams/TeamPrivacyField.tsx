import { Globe, HelpCircle, Lock } from "lucide-react";
import { Label } from "@/components/ui/label";
import { RadioCardGroup } from "@/components/ui/radio-card";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { TeamDefaultVisibility } from "./types";

export interface TeamPrivacyFieldProps {
  value: TeamDefaultVisibility;
  onValueChange: (value: TeamDefaultVisibility) => void;
  disabled?: boolean;
}

export function TeamPrivacyField({
  value,
  onValueChange,
  disabled = false,
}: TeamPrivacyFieldProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <Label>Privacy</Label>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="What team privacy controls"
                className="inline-flex items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors"
              >
                <HelpCircle className="size-3.5" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent
              side="top"
              className="max-w-xs space-y-1.5 py-2 text-left text-xs leading-relaxed text-pretty"
            >
              <p className="font-medium">Controls two things:</p>
              <ul className="list-disc space-y-1 pl-3.5">
                <li>
                  <span className="font-medium">Team visibility:</span> Private teams and
                  their member lists are only visible to team members (non-member admins
                  require audited break-glass access).
                </li>
                <li>
                  <span className="font-medium">Default for new resources:</span> New
                  projects, docs, folders, databases, and channels owned by this team
                  inherit this privacy. Changing it won&apos;t alter existing resources.
                </li>
              </ul>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
      <RadioCardGroup
        ariaLabel="Privacy"
        value={value}
        onValueChange={(v) => onValueChange(v as TeamDefaultVisibility)}
        disabled={disabled}
        className="grid gap-2"
        options={[
          {
            value: "team_private",
            title: "Private",
            description: "Only team members",
            icon: <Lock className="size-4" />,
          },
          {
            value: "company_open",
            title: "Open to company",
            description: "Everyone in the company",
            icon: <Globe className="size-4" />,
          },
        ]}
      />
    </div>
  );
}
