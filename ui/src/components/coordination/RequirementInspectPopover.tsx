import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Database, Maximize2, Pencil } from "lucide-react";
import type { RequirementDto, RequirementStrength } from "@paperclipai/shared";
import { coordinationApi } from "@/api/coordination";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectPopover } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate } from "@/lib/router";
import {
  AskPrimaryAgentInput,
  CoordinationMarkdownSection,
  VisualRuleCard,
} from "./CoordinationShared";

export function RequirementInspectPopover({
  companyId,
  requirement,
  trigger,
  onOpenDatabase,
}: {
  companyId: string;
  requirement: RequirementDto;
  trigger: ReactNode;
  onOpenDatabase?: (databaseId: string) => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(requirement.title);
  const [strength, setStrength] = useState<RequirementStrength>(requirement.strength);
  const [editingGuidance, setEditingGuidance] = useState(false);

  const updateMutation = useMutation({
    mutationFn: (patch: { title?: string; strength?: RequirementStrength; description?: string | null }) =>
      coordinationApi.updateRequirement(companyId, requirement.id, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.coordination.all });
    },
  });

  const handleTitleBlur = () => {
    const trimmed = title.trim();
    if (trimmed && trimmed !== requirement.title) {
      updateMutation.mutate({ title: trimmed });
    } else {
      setTitle(requirement.title);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setTitle(requirement.title);
          setStrength(requirement.strength);
          setEditingGuidance(false);
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        collisionPadding={16}
        style={{ maxHeight: "min(640px, calc(100dvh - 32px))" }}
        className="flex w-104 max-w-(--sz-calc-4) flex-col gap-0 overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-4 pt-3.5 pb-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="font-mono text-xs text-muted-foreground">{requirement.key}</span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onBlur={handleTitleBlur}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              aria-label="Requirement title"
              className="h-8 text-base font-medium md:text-sm"
            />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Open requirement page"
            title="Open full requirement page"
            onClick={() => {
              setOpen(false);
              navigate(`/requirements/${encodeURIComponent(requirement.id)}`);
            }}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3.5">
          {requirement.ownerDatabaseId || requirement.ownerDatabasePath ? (
            <div className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
              <span className="shrink-0 text-muted-foreground">On database</span>
              {onOpenDatabase && requirement.ownerDatabaseId ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenDatabase(requirement.ownerDatabaseId!);
                  }}
                  className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
                >
                  <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{requirement.ownerDatabaseName ?? requirement.ownerDatabasePath}</span>
                  {requirement.ownerDatabasePath ? (
                    <span className="truncate font-mono text-muted-foreground">
                      ({requirement.ownerDatabasePath})
                    </span>
                  ) : null}
                </button>
              ) : (
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{requirement.ownerDatabaseName ?? requirement.ownerDatabasePath}</span>
                  {requirement.ownerDatabasePath ? (
                    <span className="truncate font-mono text-muted-foreground">
                      ({requirement.ownerDatabasePath})
                    </span>
                  ) : null}
                </span>
              )}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">Policy level</span>
            <SelectPopover
              aria-label="Requirement policy level"
              value={strength}
              onValueChange={(val) => {
                const next = val as RequirementStrength;
                setStrength(next);
                updateMutation.mutate({ strength: next });
              }}
              options={[
                { value: "required", label: "Required" },
                { value: "expected", label: "Expected (skippable with reason)" },
                { value: "optional", label: "Optional" },
              ]}
              className="h-7 w-auto px-2.5 py-1 text-xs"
            />
          </div>

          <VisualRuleCard rule={requirement.structuredRule}>
            <AskPrimaryAgentInput
              companyId={companyId}
              compact
              placeholder="Ask agent to change stages, relations, or conditions…"
              ariaLabel="Ask Primary Agent to change requirement condition"
              contextLines={[
                `target_type: requirement`,
                `requirement_id: ${requirement.id} (key: ${requirement.key})`,
                ...(requirement.ownerDatabasePath
                  ? [`database: ${requirement.ownerDatabasePath} (id: ${requirement.ownerDatabaseId ?? ""})`]
                  : []),
                ...(requirement.ownerResponsibilityId
                  ? [`responsibility_id: ${requirement.ownerResponsibilityId}`]
                  : []),
                `current_rule: ${requirement.humanRuleSummary}`,
              ]}
              onSent={() => setOpen(false)}
            />
          </VisualRuleCard>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">Guidance</span>
              {!editingGuidance ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  onClick={() => setEditingGuidance(true)}
                >
                  <Pencil className="h-3 w-3" />
                  Edit Markdown
                </Button>
              ) : null}
            </div>

            <CoordinationMarkdownSection
              value={requirement.description ?? ""}
              ariaLabel="Requirement guidance Markdown"
              saveLabel="Save guidance"
              editing={editingGuidance}
              onEditingChange={setEditingGuidance}
              saving={updateMutation.isPending}
              minHeightClass="min-h-28"
              emptyLabel="No guidance written yet."
              onSave={(next) => updateMutation.mutateAsync({ description: next })}
            />
          </div>

          {updateMutation.error ? (
            <p role="alert" className="text-xs text-destructive">
              {describeError(updateMutation.error).body}
            </p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
