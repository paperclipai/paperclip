import { useId, useMemo, useState, type ReactNode } from "react";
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
const AGENT_PAGE_SIZE = 12;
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

function AdvisoryAgentPicker({
  agents,
  selectedAgent,
  disabled,
  onSelect,
}: {
  agents: readonly Agent[];
  selectedAgent: Agent | undefined;
  disabled: boolean;
  onSelect: (agentId: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [requestedPage, setRequestedPage] = useState(0);
  const normalizedSearch = search.trim().toLowerCase();
  const searchableAgents = useMemo(() => agents.map((agent) => ({ agent, name: agent.name.toLowerCase() })), [agents]);
  const matches = useMemo(() => normalizedSearch
    ? searchableAgents.flatMap(({ agent, name }) => name.includes(normalizedSearch) ? [agent] : [])
    : agents, [agents, normalizedSearch, searchableAgents]);
  const lastPage = Math.max(0, Math.ceil(matches.length / AGENT_PAGE_SIZE) - 1);
  const page = Math.min(requestedPage, lastPage);
  const pageStart = page * AGENT_PAGE_SIZE;
  const visibleAgents = matches.slice(pageStart, pageStart + AGENT_PAGE_SIZE);
  if (!normalizedSearch && selectedAgent && !visibleAgents.some(({ id }) => id === selectedAgent.id)) {
    visibleAgents.unshift(selectedAgent);
  }
  const options = visibleAgents.map((agent) => ({
    value: agent.id,
    title: agent.name,
    description: getTrustPreset(agent.permissions) === "low_trust_review" ? "Low Trust" : undefined,
    accessibleLabel: agent.name,
  }));

  return (
    <>
      {agents.length > AGENT_PAGE_SIZE || search ? (
        <Input
          type="search"
          aria-label="Search agents"
          placeholder="Search agents…"
          value={search}
          disabled={disabled}
          onChange={(event) => {
            setSearch(event.target.value);
            setRequestedPage(0);
          }}
        />
      ) : null}
      {options.length > 0 ? (
        <RadioCardGroup
          key={`${page}:${normalizedSearch}`}
          ariaLabel="Agent"
          className="max-h-56 overflow-y-auto p-1"
          options={options}
          value={selectedAgent?.id ?? ""}
          disabled={disabled}
          onValueChange={onSelect}
        />
      ) : (
        <p role="status" className="text-label text-muted-foreground">No agents match.</p>
      )}
      {lastPage > 0 ? (
        <div className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="ghost" aria-label="Previous agents" disabled={disabled || page === 0}
            onClick={() => setRequestedPage(page - 1)}>Previous</Button>
          <span aria-live="polite" className="text-xs text-muted-foreground">
            {pageStart + 1}–{Math.min(pageStart + AGENT_PAGE_SIZE, matches.length)} of {matches.length}
          </span>
          <Button type="button" size="sm" variant="ghost" aria-label="Next agents" disabled={disabled || page === lastPage}
            onClick={() => setRequestedPage(page + 1)}>Next</Button>
        </div>
      ) : null}
    </>
  );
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
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const assignedName = assigned ? agentsById.get(assigned.agentId)?.name : undefined;
  const selectedAgent = draft?.agentId ? agentsById.get(draft.agentId) : undefined;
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
                      {agents.length === 0 ? (
                        <p className="text-label text-muted-foreground">Assign the connection to an agent from Permissions first.</p>
                      ) : (
                        <AdvisoryAgentPicker
                          agents={agents}
                          selectedAgent={selectedAgent}
                          disabled={save.isPending}
                          onSelect={(agentId) => setDraft({ ...draft, agentId })}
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
                    disabled={save.isPending || !parsedDraft.success || (draft.mode !== "off" && !selectedAgent)}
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
