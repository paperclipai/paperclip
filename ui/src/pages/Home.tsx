import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Bot, Folder, Hash, LayoutDashboard, Plus, X } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { authApi } from "../api/auth";
import { issuesApi } from "../api/issues";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useDialogActions } from "../context/DialogContext";
import { useToastActions } from "../context/ToastContext";
import { useAccountBoundMutation } from "../hooks/useAccountBoundMutation";
import { useAgentlessOnboardingAutoOpen } from "../hooks/useAgentlessOnboardingAutoOpen";
import { usePrimaryAgentPresentation } from "../components/primary-agent/PrimaryAgentPresentation";
import { InlineEntitySelector } from "../components/InlineEntitySelector";
import { newTaskChipClassName } from "../components/NewTaskComposerChips";
import { EmptyState } from "../components/EmptyState";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { isAgentTaskTarget } from "../lib/company-members";
import { getRecentAssigneeSelectionIds, trackRecentAssignee } from "../lib/recent-assignees";
import { getLastProjectId, trackRecentProject } from "../lib/recent-projects";
import { queryKeys } from "../lib/queryKeys";
import { createUuid } from "../lib/uuid";
import { cn } from "../lib/utils";
import { useLocation } from "@/lib/router";

/** "Good morning" before noon, "Good afternoon" until 6pm, then "Good evening". */
export function greetingFor(date: Date): string {
  const hour = date.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/** First word of a display name; nothing for the local board placeholder. */
export function firstName(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0];
  if (!first || first.toLowerCase() === "board") return null;
  return first;
}

/**
 * Which agent a task from Home goes to when nobody was picked: the agent
 * last assigned in this company, then the viewer's primary agent, then the
 * CEO, then the first agent that can take work.
 */
export function defaultHomeAgentId(
  agents: readonly Agent[],
  recentSelectionIds: readonly string[],
  primaryAgentId: string | null | undefined,
): string {
  const targets = agents.filter(isAgentTaskTarget);
  const ids = new Set(targets.map((agent) => agent.id));
  const recent = recentSelectionIds
    .filter((value) => value.startsWith("agent:"))
    .map((value) => value.slice("agent:".length))
    .find((id) => ids.has(id));
  if (recent) return recent;
  const fallback = targets.find((agent) => agent.id === primaryAgentId)
    ?? targets.find((agent) => agent.role === "ceo")
    ?? targets[0];
  return fallback?.id ?? "";
}

function HomeComposer({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { openNewIssue } = useDialogActions();
  const { pushToast } = useToastActions();
  const { companies } = useCompany();
  const primaryAgent = usePrimaryAgentPresentation(companyId);
  const inputRef = useRef<HTMLInputElement>(null);
  const { key: locationKey, state } = useLocation();
  const focusFromNewSession = state?.focusHomeComposer === true;
  useEffect(() => {
    if (focusFromNewSession) inputRef.current?.focus();
  }, [focusFromNewSession, locationKey]);
  const [title, setTitle] = useState("");
  const [agentId, setAgentId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
  });
  const { data: projects } = useQuery(companyProjectsQuery(companyId));

  const agentOptions = useMemo(
    () => (agents ?? []).filter(isAgentTaskTarget).map((agent) => ({ id: agent.id, label: agent.name })),
    [agents],
  );
  const projectOptions = useMemo(
    () => (projects ?? []).filter((project) => !project.archivedAt).map((project) => ({ id: project.id, label: project.name })),
    [projects],
  );

  // Picked values win; otherwise the same defaults the full new-task dialog uses.
  const effectiveAgentId = agentId
    ?? (agents ? defaultHomeAgentId(agents, getRecentAssigneeSelectionIds(companyId), primaryAgent?.primaryAgentId) : "");
  const effectiveProjectId = projectId ?? (() => {
    const last = getLastProjectId(companyId);
    return last && projectOptions.some((option) => option.id === last) ? last : "";
  })();

  const create = useAccountBoundMutation({
    mutationFn: async (input: { title: string; agentId: string; projectId: string; idempotencyKey: string }) =>
      issuesApi.create(companyId, {
        title: input.title,
        status: "todo",
        priority: "medium",
        ...(input.agentId ? { assigneeAgentId: input.agentId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        idempotencyKey: input.idempotencyKey,
      }),
    onSuccess: (issue) => {
      if (issue.assigneeAgentId) trackRecentAssignee(issue.assigneeAgentId, companyId);
      if (issue.projectId) trackRecentProject(issue.projectId, companyId);
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.listMineByMe(companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
      const prefix = (companies.find((company) => company.id === companyId)?.issuePrefix ?? "").trim();
      const ref = issue.identifier ?? issue.id;
      pushToast({
        title: issue.assigneeAgentId ? `Created ${ref}, started work` : `Created ${ref}`,
        tone: "success",
        action: prefix ? { label: `Open ${ref}`, href: `/${prefix}/issues/${ref}` } : undefined,
      });
      setTitle("");
      inputRef.current?.focus();
    },
    onError: (error) => {
      pushToast({
        title: "Couldn't create the task",
        body: error instanceof Error ? error.message : undefined,
        tone: "error",
      });
    },
  });

  const trimmed = title.trim();
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!trimmed || create.isPending) return;
    create.mutate({ title: trimmed, agentId: effectiveAgentId, projectId: effectiveProjectId, idempotencyKey: createUuid() });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && title) {
      event.preventDefault();
      setTitle("");
    }
  };
  const openFullComposer = () => {
    openNewIssue({
      ...(trimmed ? { title: trimmed } : {}),
      ...(effectiveAgentId ? { assigneeAgentId: effectiveAgentId } : {}),
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    });
  };

  return (
    <form
      onSubmit={submit}
      data-testid="home-composer"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 pb-3 pt-3.5 shadow-sm transition-colors focus-within:border-(--rf-hairline-strong)"
    >
      <input
        ref={inputRef}
        autoFocus
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Task name"
        aria-label="Task name"
        disabled={create.isPending}
        className="w-full bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground"
      />
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          onClick={openFullComposer}
          aria-label="More options"
          title="More options"
          className={cn(newTaskChipClassName, "w-7 justify-center px-0")}
        >
          <Plus className="size-3.5" aria-hidden />
        </button>
        <InlineEntitySelector
          value={effectiveAgentId}
          options={agentOptions}
          placeholder="Agent"
          noneLabel="No agent"
          searchPlaceholder="Search agents..."
          emptyMessage="No agents found."
          onChange={(id) => setAgentId(id)}
          className={cn(newTaskChipClassName, "max-w-48")}
          triggerTestId="home-composer-agent"
          renderTriggerValue={(option) => (
            <>
              <Bot className="size-3.5 shrink-0" aria-hidden />
              <span className={cn("truncate", option && "text-foreground")}>{option?.label ?? "Agent"}</span>
            </>
          )}
        />
        <InlineEntitySelector
          value={effectiveProjectId}
          options={projectOptions}
          placeholder="Project"
          noneLabel="No project"
          noneAtTop
          searchPlaceholder="Search projects..."
          emptyMessage="No projects found."
          onChange={(id) => setProjectId(id)}
          className={cn(newTaskChipClassName, "max-w-48")}
          triggerTestId="home-composer-project"
          renderTriggerValue={(option) => (
            <>
              {option ? <Hash className="size-3.5 shrink-0" aria-hidden /> : <Folder className="size-3.5 shrink-0" aria-hidden />}
              <span className={cn("truncate", option && "text-foreground")}>{option?.label ?? "Project"}</span>
            </>
          )}
        />
        <span className="flex-1" />
        {title ? (
          <button
            type="button"
            onClick={() => { setTitle(""); inputRef.current?.focus(); }}
            aria-label="Clear"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
        <button
          type="submit"
          disabled={!trimmed || create.isPending}
          aria-label={effectiveAgentId ? "Create and start" : "Create task"}
          title={effectiveAgentId ? "Create and start (Enter)" : "Create task (Enter)"}
          className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity disabled:opacity-40"
        >
          <ArrowUp className="size-4" aria-hidden />
        </button>
      </div>
    </form>
  );
}

export function Home() {
  const { selectedCompanyId, companies } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { openOnboarding } = useDialogActions();
  const { data: session } = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const [now, setNow] = useState(() => new Date());

  // Opens onboarding once for a company with no agent (Home is where the app lands).
  useAgentlessOnboardingAutoOpen();

  useEffect(() => {
    setBreadcrumbs([{ label: "Home" }]);
  }, [setBreadcrumbs]);

  // The greeting follows the clock without a reload.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!selectedCompanyId) {
    return companies.length === 0 ? (
      <EmptyState
        icon={LayoutDashboard}
        message="Welcome to Paperclip. Set up your first organization and agent to get started."
        action="Get Started"
        onAction={openOnboarding}
      />
    ) : (
      <EmptyState icon={LayoutDashboard} message="Create or select an organization to get started." />
    );
  }

  const name = firstName(session?.user?.name);
  const greeting = greetingFor(now);

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col pt-[16vh]" data-testid="home-page">
      <h1 className="text-[36px] font-semibold tracking-[-0.9px] text-foreground">
        {name ? `${greeting}, ${name}` : greeting}
      </h1>
      <div className="mt-6">
        <HomeComposer companyId={selectedCompanyId} />
      </div>
    </div>
  );
}
