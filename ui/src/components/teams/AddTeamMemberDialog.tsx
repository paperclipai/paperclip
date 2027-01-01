import { useEffect, useMemo, useState } from "react";
import { ShieldAlert, UserPlus } from "lucide-react";
import {
  renderAccessIdentity,
  type AccessSelectOption,
} from "@/components/AccessSelectIdentity";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Identity } from "@/components/Identity";
import {
  SearchableSelect,
  type SearchableSelectGroup,
} from "@/components/SearchableSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import type { AddablePrincipal, AddTeamMemberInput, TeamMemberRole } from "./types";

export interface AddTeamMemberDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  teamName: string;
  candidates: AddablePrincipal[];
  initialSelection?: string;
  onAddMember: (input: AddTeamMemberInput) => void;
  isSubmitting?: boolean;
}

export function AddTeamMemberDialog({
  open,
  onOpenChange,
  teamName,
  candidates,
  initialSelection = "",
  onAddMember,
  isSubmitting = false,
}: AddTeamMemberDialogProps) {
  const [selection, setSelection] = useState(initialSelection);
  const [role, setRole] = useState<TeamMemberRole>("member");

  useEffect(() => {
    if (!open) return;
    setSelection(initialSelection);
    setRole("member");
  }, [open, initialSelection]);

  const groups = useMemo<SearchableSelectGroup<string, AccessSelectOption>[]>(() => {
    const people = candidates
      .filter((candidate) => candidate.principalType === "user")
      .map((candidate) => ({
        key: `user:${candidate.principalId}`,
        value: `user:${candidate.principalId}`,
        label: candidate.displayName,
        searchText: candidate.email ?? "",
        identity: (
          <Identity
            name={candidate.displayName}
            avatarUrl={candidate.avatarUrl}
            initials={candidate.avatarInitials}
            size="sm"
          />
        ),
      }));

    const agents = candidates
      .filter((candidate) => candidate.principalType === "agent")
      .map((candidate) => ({
        key: `agent:${candidate.principalId}`,
        value: `agent:${candidate.principalId}`,
        label: candidate.displayName,
        searchText: candidate.existingTeamNames.join(" "),
        identity: (
          <>
            <AgentAvatar
              agent={{
                id: candidate.principalId,
                name: candidate.displayName,
                appearance: candidate.appearance,
              }}
              size={24}
            />
            <span className="truncate">{candidate.displayName}</span>
          </>
        ),
      }));

    return [
      ...(people.length > 0 ? [{ id: "people", label: "People", options: people }] : []),
      ...(agents.length > 0 ? [{ id: "agents", label: "Agents", options: agents }] : []),
    ];
  }, [candidates]);

  const selectedCandidate = useMemo(
    () =>
      candidates.find(
        (candidate) => `${candidate.principalType}:${candidate.principalId}` === selection,
      ) ?? null,
    [candidates, selection],
  );

  const hasSingleTeamConflict = Boolean(
    selectedCandidate?.singleTeamOnly && selectedCandidate.existingTeamNames.length > 0,
  );

  const canSubmit = selectedCandidate !== null && !hasSingleTeamConflict && !isSubmitting;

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
      <DialogContent
        className="sm:max-w-md"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Add to {teamName}</DialogTitle>
          <DialogDescription className="sr-only">
            Add a person or agent to {teamName}.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex items-center gap-1.5">
            <SearchableSelect
              value={selection}
              groups={groups}
              renderValue={(option) =>
                option ? renderAccessIdentity(option) : "Add a person or agent"
              }
              renderOption={renderAccessIdentity}
              onValueChange={setSelection}
              placeholder="Add a person or agent"
              triggerAriaLabel="Add a person or agent"
              searchPlaceholder="Search people and agents"
              emptyMessage="No more members to add"
              disablePortal
              className="min-w-0 flex-1"
            />
            <NativeSelect
              aria-label="Team role"
              value={role}
              onChange={(e) => setRole(e.target.value as TeamMemberRole)}
              className="h-9 w-auto shrink-0 py-1 text-base whitespace-nowrap md:text-xs"
            >
              <option value="member">Member</option>
              <option value="lead">Lead</option>
            </NativeSelect>
          </div>

          {hasSingleTeamConflict && selectedCandidate && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground"
            >
              <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span>
                <span className="font-medium">{selectedCandidate.displayName}</span> is already in{" "}
                <span className="font-medium">{selectedCandidate.existingTeamNames.join(", ")}</span>.
                Low-trust agents can only belong to one team — remove it there first.
              </span>
            </div>
          )}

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
              <UserPlus className="size-3.5" aria-hidden="true" />
              {isSubmitting ? "Adding…" : "Add"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
