import { useState } from "react";
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  Loader2,
  Lock,
  Plus,
  ShieldCheck,
  ShieldX,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { appearanceForPalette } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { DesignSidebar } from "@/components/DesignSidebar";
import { InlineBanner } from "@/components/InlineBanner";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { TaskChatBubble } from "@/components/task-chat/TaskChatBubble";
import { TaskChatLiveRunPill } from "@/components/task-chat/TaskChatLiveRunPill";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { DesignPageShell } from "../DesignPageShell";
import { DesignProposalAccess } from "./DesignProposalAccess";

interface ProposalProject {
  id: string;
  name: string;
  visibility: "private" | "open";
  colorVar: string;
  repository: string;
}

interface ProposalAgent {
  id: string;
  name: string;
  modelLabel: string;
  shared: boolean;
  appearance: ReturnType<typeof appearanceForPalette>;
}

interface ProposalPerson {
  id: string;
  name: string;
  roleLabel: "Owner" | "Person";
  removable: boolean;
}

const PROJECTS: ProposalProject[] = [
  { id: "f500", name: "F500", visibility: "private", colorVar: "var(--interactive)", repository: "acme/f500-pipeline" },
  { id: "platform", name: "Platform", visibility: "open", colorVar: "var(--success)", repository: "acme/platform" },
];

const AGENTS: ProposalAgent[] = [
  {
    id: "mayer",
    name: "Mayer",
    modelLabel: "Gemini Carbon (High)",
    shared: true,
    appearance: appearanceForPalette("electric-grove"),
  },
  {
    id: "codex",
    name: "Codex",
    modelLabel: "GPT-5.4 (Medium)",
    shared: true,
    appearance: appearanceForPalette("pink-lemonade"),
  },
  {
    id: "researcher",
    name: "Researcher",
    modelLabel: "Claude Sonnet (High)",
    shared: false,
    appearance: appearanceForPalette("coral-current"),
  },
  {
    id: "designer",
    name: "Designer",
    modelLabel: "Claude Opus (Medium)",
    shared: true,
    appearance: appearanceForPalette("deep-tide"),
  },
];

const PEOPLE: ProposalPerson[] = [
  { id: "user-dotta", name: "Dotta", roleLabel: "Owner", removable: false },
  { id: "user-maya", name: "Maya Chen", roleLabel: "Person", removable: true },
];

const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 420));

export type PrivateProjectAccessSurface = "composer" | "recovery" | "project-access";

export interface PrivateProjectAgentAccessProposalProps {
  initialSurface?: PrivateProjectAccessSurface;
  initialProjectId?: "f500" | "platform";
  initialAgentId?: "mayer" | "codex" | "researcher" | "designer";
  initialMemberAgentIds?: string[];
  canManage?: boolean;
  failAdd?: boolean;
  initialAssigneePickerOpen?: boolean;
}

function Proposal({
  initialSurface = "composer",
  initialProjectId = "f500",
  initialAgentId = "mayer",
  initialMemberAgentIds = ["codex", "researcher"],
  canManage = true,
  failAdd = false,
  initialAssigneePickerOpen = false,
}: PrivateProjectAgentAccessProposalProps) {
  const [surface, setSurface] = useState<PrivateProjectAccessSurface>(initialSurface);
  const [projectId, setProjectId] = useState<string>(initialProjectId);
  const [agentId, setAgentId] = useState<string>(initialAgentId);
  const [memberAgentIds, setMemberAgentIds] = useState<string[]>(initialMemberAgentIds);
  const [draftBody, setDraftBody] = useState(
    "Audit the Q4 Fortune 500 enterprise pipeline and summarize the top 20 accounts.",
  );
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [assigneePickerOpen, setAssigneePickerOpen] = useState(initialAssigneePickerOpen);
  const [accessPickerOpen, setAccessPickerOpen] = useState(false);
  const [accessSearch, setAccessSearch] = useState("");
  const [addingAgentId, setAddingAgentId] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [failedAgentId, setFailedAgentId] = useState<string | null>(null);
  const [addAttempted, setAddAttempted] = useState(false);
  const [recentlyAddedAgentId, setRecentlyAddedAgentId] = useState<string | null>(null);
  const [createdTaskNotice, setCreatedTaskNotice] = useState<string | null>(null);
  const [recoveryRun, setRecoveryRun] = useState<"blocked" | "starting" | "replied">("blocked");
  const [shellNotice, setShellNotice] = useState("");

  const project = PROJECTS.find((item) => item.id === projectId) ?? PROJECTS[0]!;
  const agent = AGENTS.find((item) => item.id === agentId) ?? AGENTS[0]!;
  const isPrivateProject = project.visibility === "private";
  const agentHasAccess = !isPrivateProject || memberAgentIds.includes(agent.id);
  const mayerHasF500Access = memberAgentIds.includes("mayer");
  const isAddingCurrentAgent = addingAgentId === agent.id;

  async function grantAgentToF500(targetAgentId: string, options?: { autoRetry?: boolean }): Promise<boolean> {
    if (!canManage || addingAgentId) return false;
    setAddingAgentId(targetAgentId);
    setAddError(null);
    setFailedAgentId(null);
    await wait();
    setAddingAgentId(null);
    setAddAttempted(true);
    if (failAdd && !addAttempted) {
      setAddError("Couldn’t add project access. No permissions changed. Try again.");
      setFailedAgentId(targetAgentId);
      return false;
    }
    setMemberAgentIds((current) => (current.includes(targetAgentId) ? current : [...current, targetAgentId]));
    setRecentlyAddedAgentId(targetAgentId);
    if (options?.autoRetry) {
      setRecoveryRun("starting");
      await wait();
      setRecoveryRun("replied");
    }
    return true;
  }

  function removeAgentFromF500(targetAgentId: string) {
    if (!canManage) return;
    setMemberAgentIds((current) => current.filter((id) => id !== targetAgentId));
    if (recentlyAddedAgentId === targetAgentId) setRecentlyAddedAgentId(null);
    if (targetAgentId === "mayer") setRecoveryRun("blocked");
  }

  function handleCreateTask() {
    if (!agentHasAccess || !draftBody.trim()) return;
    setCreatedTaskNotice(`Created DEMO-43 in ${project.name} assigned to ${agent.name}.`);
  }

  const remainingAgents = AGENTS.filter((item) => !memberAgentIds.includes(item.id));
  const candidateAgents = remainingAgents.filter((item) =>
    item.name.toLowerCase().includes(accessSearch.trim().toLowerCase()),
  );

  const surfaceTabs = (
    <div
      role="tablist"
      aria-label="Private project agent access surfaces"
      className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-muted p-1"
    >
      {(
        [
          ["composer", "New task composer"],
          ["recovery", "Blocked task recovery"],
          ["project-access", "Project access"],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={surface === id}
          onClick={() => setSurface(id)}
          className={cn(
            "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
            surface === id
              ? "bg-card text-foreground shadow-(--shadow-segment)"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );

  const composerSurface = (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 py-4">
      <div className="space-y-1">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">New task</p>
        <h2 className="text-lg font-semibold text-foreground">Inline private project access check</h2>
        <p className="text-sm text-muted-foreground">
          When a private project and an agent without access are selected, warn inline and offer a one-click grant before the run fails.
        </p>
      </div>

      <div className="rounded-(--radius-task-composer) border border-border bg-card shadow-(--shadow-task-composer) dark:bg-muted">
        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
          <Popover open={projectPickerOpen} onOpenChange={setProjectPickerOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={`Project ${project.name}`}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent/60 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
              >
                <Folder className="size-3.5 shrink-0" style={{ color: project.colorVar }} aria-hidden />
                <span>{project.name}</span>
                {isPrivateProject ? (
                  <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="Private project" />
                ) : null}
                <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-60 space-y-1 p-1.5">
              {PROJECTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setProjectId(item.id);
                    setProjectPickerOpen(false);
                    setAddError(null);
                    setCreatedTaskNotice(null);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent",
                    item.id === project.id && "bg-selected text-foreground",
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Folder className="size-3.5 shrink-0" style={{ color: item.colorVar }} aria-hidden />
                    <span className="truncate font-medium">{item.name}</span>
                  </span>
                  {item.visibility === "private" ? (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Lock className="size-3" aria-hidden />
                      Private
                    </span>
                  ) : (
                    <span className="text-muted-foreground">Open</span>
                  )}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          {isPrivateProject ? (
            <button
              type="button"
              onClick={() => setSurface("project-access")}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Users className="size-3.5" aria-hidden />
              <span>{PEOPLE.length + memberAgentIds.length} members</span>
            </button>
          ) : null}
        </div>

        <div className="space-y-3 p-4">
          <textarea
            aria-label="Describe a task"
            rows={3}
            value={draftBody}
            onChange={(event) => {
              setDraftBody(event.target.value);
              setCreatedTaskNotice(null);
            }}
            placeholder="Describe a task…"
            className="w-full resize-none bg-transparent text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
          />

          {!agentHasAccess ? (
            <div data-testid="composer-private-project-warning" className="space-y-2">
              <InlineBanner
                tone="warning"
                icon={Lock}
                compact
                title={`${agent.name} doesn’t have access to ${project.name}`}
                actions={
                  canManage ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isAddingCurrentAgent}
                      onClick={() => void grantAgentToF500(agent.id)}
                      className="bg-background text-foreground hover:bg-accent"
                    >
                      {isAddingCurrentAgent ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      ) : (
                        <UserPlus className="size-3.5" aria-hidden />
                      )}
                      {isAddingCurrentAgent
                        ? `Adding ${agent.name}…`
                        : addError
                          ? "Try again"
                          : `Add ${agent.name} to ${project.name}`}
                    </Button>
                  ) : undefined
                }
              >
                <p className="text-xs leading-relaxed">
                  {canManage
                    ? `${project.name} is a private project, so ${agent.name} can’t run tasks in it until added.`
                    : `${project.name} is a private project. Only the project owner, a team lead, or an admin can add ${agent.name}. Pick an agent with access or ask an owner to add ${agent.name}.`}
                </p>
                {agent.shared ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Shared agents can retain private project context in memory across runs.
                  </p>
                ) : null}
              </InlineBanner>
              {addError ? (
                <p role="alert" className="text-xs text-destructive">
                  {addError}
                </p>
              ) : null}
            </div>
          ) : null}

          {isPrivateProject && agentHasAccess && recentlyAddedAgentId === agent.id ? (
            <div
              role="status"
              data-testid="composer-private-project-added"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/70 px-3 py-2 text-xs text-foreground"
            >
              <span className="inline-flex items-center gap-2">
                <Check className="size-3.5 shrink-0 text-success" aria-hidden />
                <span>
                  <span className="font-medium">{agent.name}</span> now has access to{" "}
                  <span className="font-medium">{project.name}</span>.
                </span>
              </span>
              <Button type="button" variant="ghost" size="xs" onClick={() => setSurface("project-access")}>
                Manage access
              </Button>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Add attachment or option">
                <Plus className="size-4" aria-hidden />
              </Button>
              {isPrivateProject ? (
                <span
                  title={`Inherited from private project ${project.name}`}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border px-3 text-xs text-muted-foreground"
                >
                  <Lock className="size-3.5" aria-hidden />
                  Private
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <Popover open={assigneePickerOpen} onOpenChange={setAssigneePickerOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    aria-label={`Assignee ${agent.name}`}
                    className="inline-flex h-9 items-center gap-2 rounded-full border border-border/80 bg-background/80 px-3 text-xs text-foreground transition-colors hover:bg-accent"
                  >
                    <AgentAvatar agent={agent} size={20} />
                    <span className="font-medium">{agent.name}</span>
                    <span className="text-muted-foreground" aria-hidden>
                      ·
                    </span>
                    <span className="hidden text-muted-foreground sm:inline">{agent.modelLabel}</span>
                    <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-72 space-y-1 p-1.5">
                  <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                    Assign agent {isPrivateProject ? `· ${project.name} access` : ""}
                  </div>
                  {AGENTS.map((candidate) => {
                    const hasAccess = !isPrivateProject || memberAgentIds.includes(candidate.id);
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        onClick={() => {
                          setAgentId(candidate.id);
                          setAssigneePickerOpen(false);
                          setAddError(null);
                          setCreatedTaskNotice(null);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-xs transition-colors hover:bg-accent",
                          candidate.id === agent.id && "bg-selected text-foreground",
                        )}
                      >
                        <span className="inline-flex min-w-0 items-center gap-2">
                          <AgentAvatar agent={candidate} size={24} />
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-foreground">{candidate.name}</span>
                            <span className="block truncate text-muted-foreground">{candidate.modelLabel}</span>
                          </span>
                        </span>
                        {isPrivateProject ? (
                          hasAccess ? (
                            <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                              <Check className="size-3 text-success" aria-hidden />
                              Access
                            </span>
                          ) : (
                            <Badge variant="outline" className="shrink-0 gap-1 text-muted-foreground">
                              <Lock className="size-2.5" aria-hidden />
                              No access
                            </Badge>
                          )
                        ) : null}
                      </button>
                    );
                  })}
                </PopoverContent>
              </Popover>

              <Button
                type="button"
                size="icon-sm"
                aria-label={
                  agentHasAccess
                    ? "Create task"
                    : "Create task (agent needs project access)"
                }
                disabled={!agentHasAccess || !draftBody.trim()}
                onClick={handleCreateTask}
                className="size-9 rounded-full"
              >
                <ArrowUp className="size-4" aria-hidden />
              </Button>
            </div>
          </div>
        </div>
      </div>

      {createdTaskNotice ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm text-foreground"
        >
          <ShieldCheck className="size-4 shrink-0 text-success" aria-hidden />
          <span>{createdTaskNotice}</span>
        </div>
      ) : null}
    </div>
  );

  const recoverySurface = (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 py-2">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono">DEMO-42</span>
          <span aria-hidden>·</span>
          <FolderOpen className="size-3.5" aria-hidden />
          <span>F500</span>
          <Lock className="size-3" aria-label="Private project" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-semibold text-foreground">Fortune 500 enterprise pipeline summary</h2>
          <IssueStatusBadge
            status={recoveryRun === "replied" ? "done" : recoveryRun === "starting" ? "in_progress" : "blocked"}
          />
        </div>
        <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <AgentAvatar agent={AGENTS[0]!} size={24} />
          Mayer
        </span>
      </section>

      <TaskChatBubble
        item={{
          id: "human-prompt",
          kind: "message",
          author: "human",
          authorName: "Dotta",
          isCurrentUser: true,
          text: "Pull the Fortune 500 enterprise list and summarize the top 20 accounts.",
        }}
      />

      {recoveryRun === "starting" ? (
        <div role="status" aria-label="Retry in progress">
          <TaskChatLiveRunPill status="running" startedAtMs={null} toolSummary={null} />
        </div>
      ) : recoveryRun === "replied" ? (
        <TaskChatBubble
          item={{
            id: "agent-reply",
            kind: "message",
            author: "agent",
            authorName: "Mayer",
            text: "Got access to F500. I’ve reviewed the pipeline and summarized the top 20 enterprise accounts below.",
          }}
        />
      ) : (
        <section
          role={mayerHasF500Access ? "status" : "alert"}
          aria-label="Private project access"
          className="space-y-4 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex items-start gap-3">
            {mayerHasF500Access ? (
              <ShieldCheck className="mt-0.5 size-5 shrink-0 text-success" aria-hidden />
            ) : (
              <ShieldX className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden />
            )}
            <div className="min-w-0 space-y-1.5">
              <h3 className="text-sm font-semibold text-foreground">
                {mayerHasF500Access ? "Mayer now has access to F500" : "Mayer doesn’t have access to F500"}
              </h3>
              <p className="text-sm text-muted-foreground">
                {mayerHasF500Access
                  ? "F500 access is saved. Retry to continue with your saved message."
                  : "F500 is a private project and Mayer is not an access member. The agent hasn’t started. Your message is saved."}
              </p>
              {!mayerHasF500Access && canManage ? (
                <p className="text-xs text-muted-foreground">
                  Shared agents can retain private project context in memory across runs.
                </p>
              ) : null}
              {!mayerHasF500Access && !canManage ? (
                <p className="text-xs text-muted-foreground">
                  Only the project owner, a team lead, or an admin can add Mayer to F500.
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pl-8">
            {mayerHasF500Access ? (
              <Button
                type="button"
                size="sm"
                onClick={async () => {
                  setRecoveryRun("starting");
                  await wait();
                  setRecoveryRun("replied");
                }}
              >
                Retry task
                <ArrowRight className="size-4" aria-hidden />
              </Button>
            ) : canManage ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={addingAgentId === "mayer"}
                  onClick={() => void grantAgentToF500("mayer", { autoRetry: true })}
                >
                  {addingAgentId === "mayer" ? (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden />
                  ) : (
                    <UserPlus className="size-3.5" aria-hidden />
                  )}
                  {addingAgentId === "mayer" ? "Adding Mayer…" : "Add Mayer to F500 & retry"}
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setSurface("project-access")}>
                  Manage project access
                </Button>
              </>
            ) : (
              <Button type="button" size="sm" variant="outline" onClick={() => setSurface("project-access")}>
                View project access
              </Button>
            )}
          </div>

          {addError ? (
            <p role="alert" className="pl-8 text-sm text-destructive">
              {addError}
            </p>
          ) : null}

          {!mayerHasF500Access ? (
            <details className="pl-8 text-xs text-muted-foreground">
              <summary className="cursor-pointer">Run details</summary>
              <dl className="mt-3 grid grid-cols-2 gap-2">
                <dt>Stopped during</dt>
                <dd>Workspace setup</dd>
                <dt>Reason</dt>
                <dd>Private project membership required</dd>
                <dt>Provider started</dt>
                <dd>No</dd>
              </dl>
            </details>
          ) : null}
        </section>
      )}
    </div>
  );

  const projectAccessSurface = (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 py-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="inline-flex size-9 items-center justify-center rounded-lg border border-border bg-card">
            <Folder className="size-4" style={{ color: "var(--interactive)" }} aria-hidden />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold text-foreground">F500</h2>
              <Badge variant="outline" className="gap-1 text-muted-foreground">
                <Lock className="size-3" aria-hidden />
                Private
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {PEOPLE.length} people · {memberAgentIds.length} {memberAgentIds.length === 1 ? "agent" : "agents"}
            </p>
          </div>
        </div>

        {canManage ? (
          <Popover open={accessPickerOpen} onOpenChange={setAccessPickerOpen}>
            <PopoverTrigger asChild>
              <Button type="button" size="sm">
                <UserPlus className="size-3.5" aria-hidden />
                Add agent
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-2.5 p-3">
              <Input
                aria-label="Search agents"
                placeholder="Search agents…"
                value={accessSearch}
                onChange={(event) => setAccessSearch(event.target.value)}
              />
              <div className="space-y-1">
                {candidateAgents.length > 0 ? (
                  candidateAgents.map((candidate) => (
                    <button
                      key={candidate.id}
                      type="button"
                      disabled={Boolean(addingAgentId)}
                      onClick={async () => {
                        const granted = await grantAgentToF500(candidate.id);
                        if (granted) {
                          setAccessPickerOpen(false);
                          setAccessSearch("");
                        }
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-xs transition-colors hover:bg-accent"
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <AgentAvatar agent={candidate} size={24} />
                        <span className="truncate font-medium text-foreground">{candidate.name}</span>
                      </span>
                      <span className="text-muted-foreground">
                        {addingAgentId === candidate.id ? "Adding…" : "Add"}
                      </span>
                    </button>
                  ))
                ) : remainingAgents.length === 0 ? (
                  <p className="px-2 py-1 text-xs text-muted-foreground">All company agents already have access.</p>
                ) : (
                  <p className="px-2 py-1 text-xs text-muted-foreground">No matching agents found.</p>
                )}
              </div>
              {addError ? (
                <div role="alert" className="space-y-1.5 rounded-md border border-destructive/40 bg-danger-surface px-2.5 py-2 text-xs text-destructive">
                  <p>{addError}</p>
                  {failedAgentId ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={Boolean(addingAgentId)}
                      onClick={async () => {
                        const granted = await grantAgentToF500(failedAgentId);
                        if (granted) {
                          setAccessPickerOpen(false);
                          setAccessSearch("");
                        }
                      }}
                    >
                      Try again
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <p className="border-t border-border pt-2 text-xs text-muted-foreground">
                Shared agents can retain private project context in memory across runs.
              </p>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>

      <section aria-label="Project access members" className="divide-y divide-border rounded-lg border border-border bg-card">
        {PEOPLE.map((person) => (
          <div key={person.id} className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground">
                {person.name.slice(0, 1)}
              </span>
              <span className="truncate text-sm font-medium text-foreground">{person.name}</span>
            </div>
            <span className="text-xs text-muted-foreground">{person.roleLabel}</span>
          </div>
        ))}

        {memberAgentIds.map((id) => {
          const item = AGENTS.find((candidate) => candidate.id === id);
          if (!item) return null;
          return (
            <div
              key={item.id}
              data-testid={`access-member-${item.id}`}
              className="flex items-center justify-between gap-3 px-4 py-3"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <AgentAvatar agent={item} size={24} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{item.modelLabel}</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-xs text-muted-foreground">Agent</span>
                {canManage ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${item.name}`}
                    onClick={() => removeAgentFromF500(item.id)}
                  >
                    <Trash2 className="size-3.5 text-muted-foreground" aria-hidden />
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </section>

      <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/60 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-foreground" aria-hidden />
        <p>
          <span className="font-medium text-foreground">Human access boundary enforced.</span> Adding an agent to F500
          does not let other people run it on F500 — every task and agent run intersects the agent’s membership with the
          requesting person’s access.
        </p>
      </div>
    </div>
  );

  return (
    <div className="[&_.design-page-navigation]:hidden md:[&_.design-page-navigation]:flex">
      <DesignPageShell
        title={
          surface === "composer"
            ? "New task"
            : surface === "recovery"
              ? "Tasks / DEMO-42"
              : "Projects / F500 / Access"
        }
        sidebarStorageKey="paperclip.proposal.private-project-agent-access.sidebar"
        sidebar={
          <DesignSidebar
            onNewTask={() => {
              setSurface("composer");
              setShellNotice("");
            }}
          />
        }
        headerActions={surfaceTabs}
      >
        {shellNotice ? (
          <p role="status" className="text-xs text-muted-foreground">
            {shellNotice}
          </p>
        ) : null}
        {surface === "composer"
          ? composerSurface
          : surface === "recovery"
            ? recoverySurface
            : projectAccessSurface}
      </DesignPageShell>
    </div>
  );
}

export function PrivateProjectAgentAccessProposal(props: PrivateProjectAgentAccessProposalProps) {
  return (
    <DesignProposalAccess>
      <Proposal {...props} />
    </DesignProposalAccess>
  );
}
