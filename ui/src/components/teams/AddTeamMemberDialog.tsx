import { useMemo, useState } from "react";
import { Bot, Check, Search, ShieldAlert, User } from "lucide-react";
import { Badge } from "@/components/ui/badge";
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
import { cn } from "@/lib/utils";
import type { AddablePrincipal, AddTeamMemberInput, TeamMemberRole } from "./types";

export interface AddTeamMemberDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  teamName: string;
  candidates: AddablePrincipal[];
  onAddMember: (input: AddTeamMemberInput) => void;
  isSubmitting?: boolean;
}

export function AddTeamMemberDialog({
  open,
  onOpenChange,
  teamName,
  candidates,
  onAddMember,
  isSubmitting = false,
}: AddTeamMemberDialogProps) {
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "user" | "agent">("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [role, setRole] = useState<TeamMemberRole>("member");

  const filteredCandidates = useMemo(() => {
    const query = search.trim().toLowerCase();
    return candidates.filter((candidate) => {
      if (kindFilter !== "all" && candidate.principalType !== kindFilter) return false;
      if (!query) return true;
      return (
        candidate.displayName.toLowerCase().includes(query) ||
        candidate.subtitle.toLowerCase().includes(query)
      );
    });
  }, [candidates, kindFilter, search]);

  const selectedCandidate = useMemo(
    () =>
      candidates.find(
        (c) => `${c.principalType}:${c.principalId}` === selectedKey,
      ) ?? null,
    [candidates, selectedKey],
  );

  const isSingleTeamConflict = (candidate: AddablePrincipal): boolean =>
    candidate.singleTeamOnly && candidate.existingTeamNames.length > 0;

  const canSubmit =
    selectedCandidate !== null && !isSingleTeamConflict(selectedCandidate) && !isSubmitting;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !selectedCandidate) return;
    onAddMember({
      principalType: selectedCandidate.principalType,
      principalId: selectedCandidate.principalId,
      role,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add member to {teamName}</DialogTitle>
          <DialogDescription>
            Choose a person or agent to grant membership in this team. Low-trust agents can only belong to one team at a time.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Search + principal type filter */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search people or agents..."
                aria-label="Search people or agents"
                className="pl-9"
              />
            </div>

            <div className="flex items-center gap-1 rounded-md border border-border bg-muted/50 p-0.5">
              {(
                [
                  { id: "all", label: "All" },
                  { id: "user", label: "Humans" },
                  { id: "agent", label: "Agents" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setKindFilter(tab.id)}
                  aria-pressed={kindFilter === tab.id}
                  className={cn(
                    "rounded px-2.5 py-1 text-xs font-medium transition-colors",
                    kindFilter === tab.id
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* Candidate list */}
          <div className="max-h-64 overflow-y-auto rounded-lg border border-border divide-y divide-border">
            {filteredCandidates.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                No matching people or agents available to add.
              </div>
            ) : (
              filteredCandidates.map((candidate) => {
                const key = `${candidate.principalType}:${candidate.principalId}`;
                const conflicted = isSingleTeamConflict(candidate);
                const selected = selectedKey === key;

                return (
                  <button
                    key={key}
                    type="button"
                    disabled={conflicted}
                    onClick={() => setSelectedKey(key)}
                    aria-pressed={selected}
                    className={cn(
                      "flex w-full items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors",
                      conflicted
                        ? "cursor-not-allowed bg-muted/40 opacity-75"
                        : selected
                          ? "bg-selected"
                          : "hover:bg-muted/60",
                    )}
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span
                        className={cn(
                          "mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border text-xs font-semibold",
                          candidate.principalType === "agent"
                            ? "bg-info-surface text-info"
                            : "bg-muted text-foreground",
                        )}
                      >
                        {candidate.principalType === "agent" ? (
                          <Bot className="size-3.5" />
                        ) : (
                          candidate.avatarInitials
                        )}
                      </span>

                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {candidate.displayName}
                          </span>
                          <Badge variant="outline" className="gap-1 text-[11px] text-muted-foreground">
                            {candidate.principalType === "agent" ? (
                              <Bot className="size-2.5" />
                            ) : (
                              <User className="size-2.5" />
                            )}
                            {candidate.principalType === "agent" ? "Agent" : "Human"}
                          </Badge>
                          {candidate.trustLevel === "low_trust_review" && (
                            <Badge className="gap-1 border-warning/30 bg-warning-surface text-warning">
                              <ShieldAlert className="size-3" />
                              Low-Trust · Single-Team
                            </Badge>
                          )}
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {candidate.subtitle}
                        </p>

                        {conflicted && (
                          <p className="flex items-start gap-1.5 rounded border border-warning/30 bg-warning-surface px-2 py-1 text-[11px] text-warning">
                            <ShieldAlert className="mt-0.5 size-3 shrink-0" />
                            <span>
                              Already assigned to{" "}
                              <strong className="font-semibold">
                                {candidate.existingTeamNames.join(", ")}
                              </strong>
                              . Low-trust agents enforce a single-team-only rule—remove it from its current team first.
                            </span>
                          </p>
                        )}
                      </div>
                    </div>

                    {selected && !conflicted && (
                      <Check className="mt-1 size-4 shrink-0 text-foreground" />
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Role selector */}
          <div className="space-y-2">
            <Label>Team role</Label>
            <RadioCardGroup
              ariaLabel="Team role"
              value={role}
              onValueChange={(v) => setRole(v as TeamMemberRole)}
              className="grid gap-2 sm:grid-cols-2"
              options={[
                {
                  value: "member",
                  title: "Member",
                  description: "Access team-private resources, connectors, and records.",
                },
                {
                  value: "lead",
                  title: "Lead",
                  description: "Manage team members, settings, and receive break-glass alerts.",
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
              {isSubmitting ? "Adding..." : "Add to team"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
