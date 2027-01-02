import { useId, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { githubAdvisoryAccessSchema, type Agent, type GitHubAdvisoryAccess, type ToolCatalogEntry } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { toolsApi } from "@/api/tools";
import { InlineBanner } from "@/components/InlineBanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RadioCardGroup } from "@/components/ui/radio-card";
import { useCompany } from "@/context/CompanyContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { getTrustPreset } from "@/lib/trust-policy-ui";
import { cn } from "@/lib/utils";
import { ActionTestDialog } from "./ActionTestDialog";
import { actionLabel } from "./action-permissions";

const off: GitHubAdvisoryAccess = { mode: "off", agentId: null, repository: null };
type AdvisoryAccessDraft = {
  mode: GitHubAdvisoryAccess["mode"];
  agentId: string | null;
  repository: string | null;
};

const permissionModes = [
  { value: "off", title: "Off" },
  { value: "ask_first", title: "Ask first" },
  { value: "allowed", title: "Allowed" },
];

function permissionLabel(mode: GitHubAdvisoryAccess["mode"]) {
  return permissionModes.find((option) => option.value === mode)?.title ?? "Off";
}

export function GitHubAdvisoryActionReview({ entry, controls }: { entry: ToolCatalogEntry; controls: ReactNode }) {
  const title = actionLabel(entry);
  return (
    <section aria-label="Security advisories" className="space-y-3 rounded-lg border border-border p-4">
      <h3 className="text-label font-semibold">Security advisories</h3>
      <article aria-label={title} className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h4 className="flex items-center gap-2 text-sm font-medium">
            {title}
            <Badge variant="outline">Read</Badge>
          </h4>
          <p className="mt-0.5 text-xs text-muted-foreground">Limit advisory reads to one agent and repository.</p>
        </div>
        {controls}
      </article>
    </section>
  );
}

export function GitHubAdvisoryActionControls({
  entry,
  connectionId,
  appName,
  agents,
  disabled,
}: {
  entry: ToolCatalogEntry;
  connectionId: string;
  appName: string;
  agents: readonly Agent[];
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const { selectedCompanyId } = useCompany();
  const repositoryInputId = useId();
  const accessKey = queryKeys.tools.githubAdvisoryAccess(connectionId, entry.id);
  const access = useQuery({
    queryKey: accessKey,
    queryFn: ({ signal }) => toolsApi.getGitHubAdvisoryAccess(connectionId, entry.id, { signal }),
  });
  const [draft, setDraft] = useState<AdvisoryAccessDraft | null>(null);
  const [testOpen, setTestOpen] = useState(false);
  const grant = access.data?.grant;
  const assigned = grant && grant.mode !== "off" ? grant : null;
  const assignedName = agents.find((agent) => agent.id === assigned?.agentId)?.name;
  const title = actionLabel(entry);
  const save = useMutation({
    mutationFn: (input: GitHubAdvisoryAccess) => toolsApi.saveGitHubAdvisoryAccess(connectionId, entry.id, input),
    onSuccess: async (result) => {
      queryClient.setQueryData(accessKey, result);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.tools.catalog(connectionId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tools.testAgentAccessesForConnection(connectionId) }),
        ...(selectedCompanyId ? [
          queryClient.invalidateQueries({ queryKey: queryKeys.tools.connectionProfileConfiguration(selectedCompanyId, connectionId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.tools.policies(selectedCompanyId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId) }),
        ] : []),
      ]);
      setDraft(null);
    },
  });
  const candidateAgents = agents.map((agent) => ({
    value: agent.id,
    title: agent.name,
    description: getTrustPreset(agent.permissions) === "low_trust_review" ? "Low Trust" : undefined,
    accessibleLabel: agent.name,
  }));
  const parsedDraft = githubAdvisoryAccessSchema.safeParse(draft?.mode === "off" ? off : draft);
  const [owner, repo] = assigned?.repository?.split("/") ?? [];

  return (
    <div className="flex flex-wrap items-center gap-2">
      {!access.data && access.isPending ? (
        <span role="status" className="text-xs text-muted-foreground">Checking access…</span>
      ) : !access.data ? (
        <Button type="button" size="sm" variant="ghost" onClick={() => void access.refetch()}>Retry loading access</Button>
      ) : (
        <>
          <Badge variant="outline">{permissionLabel(grant?.mode ?? "off")}</Badge>
          {assigned ? <span className="text-xs text-muted-foreground">{assignedName ?? "Selected agent"} · {assigned.repository}</span> : null}
          <Dialog open={draft !== null} onOpenChange={(open) => {
            if (open) {
              save.reset();
              setDraft(grant ?? off);
            } else if (!save.isPending) {
              setDraft(null);
            }
          }}>
            <DialogTrigger asChild>
              <Button type="button" size="sm" variant="outline" disabled={disabled || save.isPending}>Configure access</Button>
            </DialogTrigger>
            {draft !== null ? (
              <DialogContent className={cn(ANALYTICS_MASK_CLASS, "max-h-(--sz-85vh) overflow-y-auto sm:max-w-xl")} showCloseButton={!save.isPending}>
                <DialogHeader className="text-left">
                  <DialogTitle>Configure action access</DialogTitle>
                  <DialogDescription>{title}</DialogDescription>
                </DialogHeader>
                <section className="space-y-2">
                  <h3 className="text-label font-semibold">Permission</h3>
                  <RadioCardGroup
                    ariaLabel="Permission"
                    className="grid-cols-3"
                    options={permissionModes}
                    value={draft.mode}
                    disabled={save.isPending}
                    onValueChange={(mode) => setDraft({ ...draft, mode: mode as GitHubAdvisoryAccess["mode"] })}
                  />
                </section>
                {draft.mode !== "off" ? (
                  <>
                    <section className="space-y-2">
                      <h3 className="text-label font-semibold">Agent</h3>
                      {candidateAgents.length === 0 ? (
                        <p className="text-label text-muted-foreground">Assign the connection to an agent from Permissions first.</p>
                      ) : (
                        <RadioCardGroup
                          ariaLabel="Agent"
                          className="max-h-56 overflow-y-auto p-1"
                          options={candidateAgents}
                          value={draft.agentId ?? ""}
                          disabled={save.isPending}
                          onValueChange={(agentId) => setDraft({ ...draft, agentId })}
                        />
                      )}
                    </section>
                    <div className="space-y-2">
                      <label htmlFor={repositoryInputId} className="text-label font-semibold">Repository</label>
                      <Input
                        id={repositoryInputId}
                        placeholder="owner/repository"
                        value={draft.repository ?? ""}
                        disabled={save.isPending}
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(event) => setDraft({ ...draft, repository: event.target.value })}
                      />
                      <p className="text-xs text-muted-foreground">Enter a repository the GitHub connection can read.</p>
                    </div>
                  </>
                ) : null}
                {save.error ? (
                  <div role="alert"><InlineBanner tone="danger" compact>{describeError(save.error).body}</InlineBanner></div>
                ) : null}
                <DialogFooter className="flex-row items-center justify-between border-t pt-4 sm:justify-between">
                  <Button type="button" size="sm" variant="ghost" disabled={save.isPending} onClick={() => setDraft(null)}>Cancel</Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={save.isPending || !parsedDraft.success || (draft.mode !== "off" && (
                      !candidateAgents.some((agent) => agent.value === draft.agentId)
                    ))}
                    onClick={() => { if (parsedDraft.success) save.mutate(parsedDraft.data); }}
                  >
                    {save.isPending ? "Saving…" : "Save access"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            ) : null}
          </Dialog>
          {assigned?.agentId && owner && repo ? (
            <>
              <Button type="button" size="sm" variant="ghost" disabled={disabled || save.isPending} onClick={() => setTestOpen(true)}>
                {assignedName ? `Test as ${assignedName}` : "Test as selected agent"}
              </Button>
              {testOpen ? (
                <ActionTestDialog
                  connectionId={connectionId}
                  appName={appName}
                  entry={entry}
                  open={testOpen}
                  onOpenChange={setTestOpen}
                  initialAgentId={assigned.agentId}
                  initialParameters={{ owner, repo }}
                />
              ) : null}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
