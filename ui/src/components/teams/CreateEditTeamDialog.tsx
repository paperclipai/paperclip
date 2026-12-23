import { useEffect, useState } from "react";
import { Globe, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioCardGroup } from "@/components/ui/radio-card";
import type {
  CreateTeamInput,
  TeamDefaultVisibility,
  TeamSummary,
} from "./types";

export interface CreateEditTeamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "create" | "edit";
  initialTeam?: Pick<TeamSummary, "name" | "defaultVisibility"> | null;
  onSubmit: (input: CreateTeamInput) => void;
  isSubmitting?: boolean;
}

export function CreateEditTeamDialog({
  open,
  onOpenChange,
  mode,
  initialTeam = null,
  onSubmit,
  isSubmitting = false,
}: CreateEditTeamDialogProps) {
  const [name, setName] = useState(initialTeam?.name ?? "");
  const [defaultVisibility, setDefaultVisibility] = useState<TeamDefaultVisibility>(
    initialTeam?.defaultVisibility ?? "team_private",
  );

  useEffect(() => {
    if (!open) return;
    setName(initialTeam?.name ?? "");
    setDefaultVisibility(initialTeam?.defaultVisibility ?? "team_private");
  }, [open, initialTeam]);

  const canSubmit = name.trim().length > 0 && !isSubmitting;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmit({
      name: name.trim(),
      defaultVisibility,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "Create team" : "Edit team"}</DialogTitle>
          <DialogDescription className="sr-only">
            {mode === "create" ? "Set the team name and privacy." : "Update the team name and privacy."}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="team-dialog-name">Name</Label>
            <Input
              id="team-dialog-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Sales"
              autoFocus
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label>Privacy</Label>
            <RadioCardGroup
              ariaLabel="Privacy"
              value={defaultVisibility}
              onValueChange={(v) => setDefaultVisibility(v as TeamDefaultVisibility)}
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

          <div className="flex items-center justify-between pt-2">
            <Button
              type="button"
              variant="ghost"
              className="-ml-3"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {isSubmitting
                ? mode === "create"
                  ? "Creating…"
                  : "Saving…"
                : mode === "create"
                  ? "Create team"
                  : "Save changes"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
