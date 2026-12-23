import { useEffect, useState } from "react";
import { Globe, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ColorSwatch } from "@/components/ui/color-swatch";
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
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { TEAM_COLOR_OPTIONS, TEAM_ICON_OPTIONS, TeamBadge } from "./TeamBadge";
import type {
  CreateTeamInput,
  TeamDefaultVisibility,
  TeamIconName,
  TeamSummary,
} from "./types";

export interface CreateEditTeamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "create" | "edit";
  initialTeam?: Pick<
    TeamSummary,
    "name" | "slug" | "description" | "color" | "icon" | "defaultVisibility"
  > | null;
  onSubmit: (input: CreateTeamInput) => void;
  isSubmitting?: boolean;
}

function slugifyTeamName(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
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
  const [slug, setSlug] = useState(initialTeam?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(mode === "edit");
  const [description, setDescription] = useState(initialTeam?.description ?? "");
  const [color, setColor] = useState<string>(
    initialTeam?.color ?? TEAM_COLOR_OPTIONS[0].value,
  );
  const [icon, setIcon] = useState<TeamIconName>(initialTeam?.icon ?? "users");
  const [defaultVisibility, setDefaultVisibility] = useState<TeamDefaultVisibility>(
    initialTeam?.defaultVisibility ?? "team_private",
  );

  useEffect(() => {
    if (!open) return;
    setName(initialTeam?.name ?? "");
    setSlug(initialTeam?.slug ?? "");
    setSlugTouched(mode === "edit");
    setDescription(initialTeam?.description ?? "");
    setColor(initialTeam?.color ?? TEAM_COLOR_OPTIONS[0].value);
    setIcon(initialTeam?.icon ?? "users");
    setDefaultVisibility(initialTeam?.defaultVisibility ?? "team_private");
  }, [open, initialTeam, mode]);

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!slugTouched && mode === "create") {
      setSlug(slugifyTeamName(nextName));
    }
  };

  const canSubmit = name.trim().length > 0 && slug.trim().length > 0 && !isSubmitting;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmit({
      name: name.trim(),
      slug: slug.trim(),
      description: description.trim() || null,
      color,
      icon,
      defaultVisibility,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <TeamBadge icon={icon} color={color} size="md" />
            <div>
              <DialogTitle>{mode === "create" ? "Create team" : "Edit team"}</DialogTitle>
              <DialogDescription>
                {mode === "create"
                  ? "Define a team boundary for humans, agents, connectors, and private resources."
                  : "Update this team’s identity and default resource visibility."}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="team-dialog-name">Team name</Label>
              <Input
                id="team-dialog-name"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="e.g. Sales"
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="team-dialog-slug">Slug</Label>
              <Input
                id="team-dialog-slug"
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value);
                }}
                placeholder="e.g. sales"
                className="font-mono"
                required
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="team-dialog-description">Description</Label>
            <Textarea
              id="team-dialog-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What does this team own? (e.g. Shared sales inbox, CRM connectors, and deal pipeline)"
              rows={2}
            />
          </div>

          {/* Color & Icon pickers */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label>Accent color</Label>
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Team color">
                {TEAM_COLOR_OPTIONS.map((swatch) => (
                  <ColorSwatch
                    key={swatch.value}
                    color={swatch.value}
                    label={swatch.label}
                    title={swatch.label}
                    selected={color === swatch.value}
                    onSelect={() => setColor(swatch.value)}
                    variant="project"
                  />
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <Label>Icon</Label>
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Team icon">
                {TEAM_ICON_OPTIONS.map(({ value, label, Icon }) => {
                  const selected = icon === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-label={label}
                      aria-pressed={selected}
                      title={label}
                      onClick={() => setIcon(value)}
                      className={cn(
                        "inline-flex size-8 items-center justify-center rounded-md border transition-colors",
                        selected
                          ? "border-foreground bg-selected text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Default visibility */}
          <div className="space-y-2">
            <Label>Default resource visibility</Label>
            <RadioCardGroup
              ariaLabel="Default resource visibility"
              value={defaultVisibility}
              onValueChange={(v) => setDefaultVisibility(v as TeamDefaultVisibility)}
              className="grid gap-2"
              options={[
                {
                  value: "team_private",
                  title: "Team-private",
                  description:
                    "New projects, secrets, connectors, and records owned by this team stay visible only to team members.",
                  icon: <Lock className="size-4" />,
                },
                {
                  value: "company_open",
                  title: "Company-open",
                  description:
                    "Anyone in the company can view team resources by default while membership still governs edits and connector grants.",
                  icon: <Globe className="size-4" />,
                },
              ]}
            />
          </div>

          {/* Shared form footer: subdued Cancel on left, primary action on right */}
          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button type="submit" variant="cta" disabled={!canSubmit}>
              {isSubmitting
                ? mode === "create"
                  ? "Creating..."
                  : "Saving..."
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
