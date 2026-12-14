import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database, Pencil } from "lucide-react";
import type { RequirementKind, RequirementStrength } from "@paperclipai/shared";
import { coordinationApi } from "@/api/coordination";
import { describeError } from "@/api/errors";
import {
  AskPrimaryAgentInput,
  CoordinationMarkdownSection,
  SkillNameChip,
  VisualRuleCard,
} from "@/components/coordination/CoordinationShared";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectPopover } from "@/components/ui/select";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";

const KIND_LABELS: Record<RequirementKind, string> = {
  existence: "Existence check",
  state: "Stage & relation readiness",
  quantity: "Quantity threshold",
  quality: "Review & sign-off",
  temporal: "Timing window",
};

function extractReferencedSkillSlugsFromMarkdown(markdown: string | null | undefined): string[] {
  if (!markdown) return [];
  const matches = new Set<string>();
  const re = /(?:^|[\s`(/])\/([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?=$|[\s`),.:;!?])/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    if (match[1]) matches.add(match[1]);
  }
  return [...matches];
}

export function RequirementDetail() {
  const { requirementId } = useParams<{ requirementId: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingGuidance, setEditingGuidance] = useState(false);

  const requirementQuery = useQuery({
    queryKey: queryKeys.coordination.requirement(
      selectedCompanyId ?? "__none__",
      requirementId ?? "__none__",
    ),
    queryFn: () => coordinationApi.getRequirement(selectedCompanyId!, requirementId!),
    enabled: Boolean(selectedCompanyId && requirementId),
  });

  const requirement = requirementQuery.data?.requirement;

  useEffect(() => {
    setBreadcrumbs([
      ...(requirement?.ownerResponsibilityId && requirement.ownerResponsibilityTitle
        ? [
            { label: "Dashboard", href: "/responsibilities" },
            {
              label: requirement.ownerResponsibilityTitle,
              href: `/responsibilities/${encodeURIComponent(requirement.ownerResponsibilityId)}`,
            },
          ]
        : [{ label: "Records", href: "/records" }]),
      { label: requirement?.title ?? "Requirement" },
    ]);
  }, [setBreadcrumbs, requirement]);

  const updateMutation = useMutation({
    mutationFn: (patch: {
      title?: string;
      strength?: RequirementStrength;
      description?: string | null;
    }) => coordinationApi.updateRequirement(selectedCompanyId!, requirementId!, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.coordination.requirement(selectedCompanyId!, requirementId!),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.coordination.all });
    },
  });

  const referencedSkills = useMemo(
    () => extractReferencedSkillSlugsFromMarkdown(requirement?.description),
    [requirement?.description],
  );

  if (!selectedCompanyId || !requirementId) return null;

  return (
    <QueryView
      query={requirementQuery}
      size="page"
      action="load this requirement"
      loading={<PageSkeleton variant="detail" />}
      notFound={
        <div className="mx-auto flex max-w-xl flex-col items-start gap-3 py-10">
          <h1 className="text-xl font-semibold text-foreground">Requirement not found</h1>
          <Button asChild variant="outline">
            <Link to="/records">Back to records</Link>
          </Button>
        </div>
      }
    >
      {({ requirement: req }) => (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-12">
          <header className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
              <span>{req.key}</span>
              <span>·</span>
              <span>{KIND_LABELS[req.kind]}</span>
              <span>·</span>
              <span>
                {req.metRecordCount}/{req.activeRecordCount} active records met
              </span>
            </div>

            {editingTitle ? (
              <Input
                value={titleDraft}
                autoFocus
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => {
                  const trimmed = titleDraft.trim();
                  setEditingTitle(false);
                  if (trimmed && trimmed !== req.title) {
                    updateMutation.mutate({ title: trimmed });
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") setEditingTitle(false);
                }}
                aria-label="Requirement title"
                className="h-10 text-xl font-semibold"
              />
            ) : (
              <h1
                className="cursor-text text-2xl font-semibold tracking-tight text-foreground"
                onClick={() => {
                  setTitleDraft(req.title);
                  setEditingTitle(true);
                }}
              >
                {req.title}
              </h1>
            )}
          </header>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Left column: Policy level & Guidance MarkdownEditor */}
            <div className="flex flex-col gap-5 lg:col-span-7">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background px-3.5 py-2.5">
                <span className="text-xs font-medium text-muted-foreground">Policy level</span>
                <SelectPopover
                  aria-label="Requirement policy level"
                  value={req.strength}
                  onValueChange={(val) =>
                    updateMutation.mutate({ strength: val as RequirementStrength })
                  }
                  options={[
                    { value: "required", label: "Required" },
                    { value: "expected", label: "Expected (skippable with reason)" },
                    { value: "optional", label: "Optional" },
                  ]}
                  className="h-8 w-auto px-2.5 py-1 text-xs"
                />
              </div>

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">Guidance</h2>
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
                  value={req.description ?? ""}
                  placeholder="Write human and agent guidance for satisfying or reviewing this requirement…"
                  ariaLabel="Requirement guidance Markdown"
                  saveLabel="Save guidance"
                  editing={editingGuidance}
                  onEditingChange={setEditingGuidance}
                  saving={updateMutation.isPending}
                  minHeightClass="min-h-56"
                  emptyLabel="No guidance written yet."
                  onSave={(next) => updateMutation.mutateAsync({ description: next })}
                />
              </section>

              {updateMutation.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {describeError(updateMutation.error).body}
                </p>
              ) : null}
            </div>

            {/* Right column: General Agent Prompt UP TOP, then On Database, Enforced Rule, and Skills */}
            <aside className="flex flex-col gap-4 lg:col-span-5">
              <section className="flex flex-col gap-2 rounded-xl border border-border/80 bg-muted/20 p-3.5">
                <h2 className="text-xs font-medium text-foreground">Edit with agent</h2>
                <AskPrimaryAgentInput
                  companyId={selectedCompanyId}
                  placeholder="Ask agent to update this requirement, its rule, reviewer, or guidance…"
                  ariaLabel="Ask primary agent to edit this requirement"
                  contextLines={[
                    `target_type: requirement`,
                    `requirement_id: ${req.id} (key: ${req.key})`,
                    ...(req.ownerDatabasePath
                      ? [`database: ${req.ownerDatabasePath} (id: ${req.ownerDatabaseId ?? ""})`]
                      : []),
                    ...(req.ownerResponsibilityId
                      ? [`responsibility_id: ${req.ownerResponsibilityId}`]
                      : []),
                    `current_rule: ${req.humanRuleSummary}`,
                  ]}
                />
              </section>

              {req.ownerDatabasePath || req.ownerDatabaseName ? (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background px-3.5 py-2.5 text-xs">
                  <span className="shrink-0 text-muted-foreground">On database</span>
                  {req.ownerDatabasePath ? (
                    <Link
                      to={`/records/${req.ownerDatabasePath}`}
                      className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
                    >
                      <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        {req.ownerDatabaseName ?? req.ownerDatabasePath}
                      </span>
                      <span className="truncate font-mono text-muted-foreground">
                        ({req.ownerDatabasePath})
                      </span>
                    </Link>
                  ) : (
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{req.ownerDatabaseName}</span>
                    </span>
                  )}
                </div>
              ) : null}

              <VisualRuleCard rule={req.structuredRule} title="Enforced rule" />

              {referencedSkills.length > 0 ? (
                <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background p-3.5">
                  <h2 className="text-xs font-medium text-muted-foreground">Skills referenced</h2>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {referencedSkills.map((slug) => (
                      <SkillNameChip
                        key={slug}
                        slug={slug}
                        tooltip={`Referenced in "${req.title}" guidance`}
                      />
                    ))}
                  </div>
                </section>
              ) : null}
            </aside>
          </div>
        </div>
      )}
    </QueryView>
  );
}
