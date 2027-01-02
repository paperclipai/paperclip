import { useMemo, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CONNECTABLE_APP_DEFINITIONS } from "@paperclipai/shared";
import {
  Check,
  Code2,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Layers,
  Link2,
  LockKeyhole,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
  Settings,
} from "lucide-react";
import { GithubIcon } from "@/components/icons/github-icon";
import { usePortalScrollUnlock } from "@/components/ProjectIconColorPicker";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { queryKeys } from "@/lib/queryKeys";
import { fuzzyTextMatchesQuery } from "@/lib/searchable-select";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import type {
  ProposalArtifactItem,
  ProposalChatItem,
  ProposalGitAuthorizationOption,
  ProposalRepository,
  SelectedProposalRepository,
} from "./fixtures";

export type RepoPickerState = "ready" | "disconnected" | "loading" | "empty" | "error";

export function GitHubConnectionPreview({
  onComplete,
  onCancel,
}: {
  onComplete: () => void;
  onCancel: () => void;
}) {
  const client = useMemo(() => {
    const c = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchOnMount: false } },
    });
    c.setQueryData(queryKeys.apps.gallery("company-storybook"), {
      apps: CONNECTABLE_APP_DEFINITIONS.filter((app) => app.slug === "github").map((app) => ({
        ...app,
        ownershipAvailability: {
          platform_shared: true,
          platform_provisioned: false,
          customer: true,
          dcr: true,
        },
      })),
      capabilities: {
        canSetCompanyInstall: true,
        canCreateOrganizationGrant: true,
        canConnectAsCurrentUser: true,
      },
    });
    c.setQueryData(queryKeys.tools.applications("company-storybook"), { applications: [] });
    c.setQueryData(queryKeys.tools.connections("company-storybook"), { connections: [] });
    return c;
  }, []);

  return (
    <QueryClientProvider client={client}>
      <div
        onClickCapture={(event) => {
          const button = (event.target as HTMLElement).closest("button");
          if (button?.textContent?.trim() === "Continue to GitHub") {
            event.preventDefault();
            event.stopPropagation();
            onComplete();
          }
        }}
      >
        <ConnectionSetupFlow host="dialog" serviceSlug="github" onComplete={onComplete} onCancel={onCancel} />
      </div>
    </QueryClientProvider>
  );
}

export function ArtifactKindIcon({ kind, className }: { kind: ProposalArtifactItem["kind"]; className?: string }) {
  switch (kind) {
    case "doc":
      return <FileText className={className} aria-hidden="true" />;
    case "sheet":
      return <FileSpreadsheet className={className} aria-hidden="true" />;
    case "code":
      return <FileCode2 className={className} aria-hidden="true" />;
    case "image":
      return <FileImage className={className} aria-hidden="true" />;
    case "html":
    default:
      return <Layers className={className} aria-hidden="true" />;
  }
}

export function ChatKindIcon({ kind, className }: { kind: ProposalChatItem["kind"]; className?: string }) {
  return kind === "task"
    ? <Code2 className={className} aria-hidden="true" />
    : <MessageCircle className={className} aria-hidden="true" />;
}

export function RepositorySearchList({
  available,
  selectedIds,
  state,
  onToggleRepo,
  onConnectGitHub,
  onRefresh,
  refreshing,
  onRetry,
  mode = "popover",
  onDone,
}: {
  available: ProposalRepository[];
  selectedIds: Set<string>;
  state: RepoPickerState;
  onToggleRepo: (repo: ProposalRepository) => void;
  onConnectGitHub: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  onRetry: () => void;
  mode?: "popover" | "inline";
  onDone?: () => void;
}) {
  const [query, setQuery] = useState("");
  const listScrollRef = usePortalScrollUnlock<HTMLDivElement>();

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    const list = trimmed
      ? available.filter((repo) =>
          fuzzyTextMatchesQuery(`${repo.fullName} ${repo.connections.join(" ")}`, trimmed),
        )
      : available;
    const selected = list.filter((repo) => selectedIds.has(repo.id));
    const unselected = list.filter((repo) => !selectedIds.has(repo.id));
    return { selected, unselected };
  }, [available, query, selectedIds]);

  if (state === "disconnected") {
    return (
      <div className="flex flex-col gap-3 p-4">
        <div className="flex items-center gap-2.5">
          <GithubIcon className="size-5 shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Connect GitHub to add repositories</p>
            <p className="text-xs text-muted-foreground">
              Choose from repositories available through your personal or organization GitHub connections.
            </p>
          </div>
        </div>
        <div className="flex items-center justify-end gap-2">
          {onDone && (
            <Button type="button" variant="ghost" size="sm" onClick={onDone}>
              Cancel
            </Button>
          )}
          <Button type="button" size="sm" onClick={onConnectGitHub}>
            <GithubIcon className="size-4" />
            Connect GitHub
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-col">
      <div className={cn("flex items-center gap-1.5 border-b border-border px-3 py-2", mode === "inline" && "px-0 pt-0")}>
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-input bg-transparent px-2.5 focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            type="text"
            aria-label="Search all repositories"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search all repositories…"
            autoFocus
            className="h-8 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Refresh repositories"
            title="Refresh repositories"
            onClick={onRefresh}
            disabled={refreshing}
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Configure GitHub connections"
            title="Configure GitHub connections"
            onClick={onConnectGitHub}
          >
            <Settings className="size-3.5" />
          </Button>
        </div>
      </div>

      <div
        ref={listScrollRef}
        role="listbox"
        aria-label="Available repositories"
        aria-multiselectable="true"
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain touch-pan-y p-1",
          mode === "popover" ? "max-h-64" : "mt-2 max-h-72 rounded-lg border border-border",
        )}
      >
        {state === "loading" ? (
          <p role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
            Loading GitHub repositories…
          </p>
        ) : state === "error" ? (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">Couldn’t load repositories.</p>
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : state === "empty" ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            No accessible repositories found. Connect an account with repo access.
          </p>
        ) : filtered.selected.length === 0 && filtered.unselected.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            No repositories match “{query}”.
          </p>
        ) : (
          <>
            {filtered.selected.map((repo) => (
              <RepoOptionRow key={repo.id} repo={repo} selected onToggle={() => onToggleRepo(repo)} />
            ))}
            {filtered.selected.length > 0 && filtered.unselected.length > 0 && (
              <div className="my-1 border-t border-border" role="separator" />
            )}
            {filtered.unselected.map((repo) => (
              <RepoOptionRow key={repo.id} repo={repo} selected={false} onToggle={() => onToggleRepo(repo)} />
            ))}
          </>
        )}
      </div>

      <div className={cn("flex items-center justify-between gap-2 border-t border-border px-2 py-2", mode === "inline" && "px-0 pb-0 pt-3")}>
        <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={onConnectGitHub}>
          <Plus className="size-3.5" />
          Connect GitHub account
        </Button>
        {onDone && (
          <Button type="button" size="sm" onClick={onDone}>
            Done{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}
          </Button>
        )}
      </div>
    </div>
  );
}

function RepoOptionRow({
  repo,
  selected,
  onToggle,
}: {
  repo: ProposalRepository;
  selected: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onToggle}
      className={cn(
        "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm outline-none transition-colors",
        uiStyle("hover:bg-accent focus-visible:bg-accent", "hover:bg-muted focus-visible:bg-selected"),
        selected && uiStyle("bg-accent/60", "bg-selected/70"),
      )}
    >
      <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-foreground">{repo.fullName}</span>
        {repo.connections.length > 0 && (
          <span className="truncate text-xs text-muted-foreground">{repo.connections.join(" · ")}</span>
        )}
      </span>
      {repo.private && <LockKeyhole className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private repository" />}
      <Check className={cn("size-4 shrink-0 text-foreground transition-opacity", selected ? "opacity-100" : "opacity-0")} aria-hidden="true" />
    </button>
  );
}

export function RepoConfigFields({
  entry,
  isDefault,
  canSetDefault,
  onSetDefault,
  onChangeBaseRef,
}: {
  entry: SelectedProposalRepository;
  isDefault: boolean;
  canSetDefault: boolean;
  onSetDefault: () => void;
  onChangeBaseRef: (branch: string) => void;
}) {
  const branchGroups = useMemo(
    () => [
      {
        id: "branches",
        label: "Branches",
        options: entry.repo.branches.map((branch) => ({
          key: branch,
          value: branch,
          label: branch,
          searchText: branch === entry.repo.defaultBranch ? "default" : "",
        })),
      },
    ],
    [entry.repo.branches, entry.repo.defaultBranch],
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{entry.repo.fullName}</p>
          <p className="truncate text-xs text-muted-foreground">{entry.repo.connections.join(" · ")}</p>
        </div>
        {entry.repo.private && (
          <Badge variant="secondary" className="shrink-0 gap-1">
            <LockKeyhole className="size-3" />
            Private
          </Badge>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">Base branch</span>
        <SearchableSelect
          value={entry.baseRef}
          groups={branchGroups}
          onValueChange={(value) => onChangeBaseRef(value)}
          placeholder="Choose branch"
          searchPlaceholder="Search branches…"
          triggerAriaLabel={`Base branch for ${entry.repo.fullName}`}
          triggerClassName="h-8 text-xs"
          renderOption={(option) => (
            <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <span className="truncate font-mono text-xs">{option.label}</span>
              {option.value === entry.repo.defaultBranch && (
                <span className="text-xs text-muted-foreground">default</span>
              )}
            </span>
          )}
        />
      </div>

      {canSetDefault && (
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5">
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">Default task worktree</p>
            <p className="text-xs text-muted-foreground">Used first when tasks start in this project.</p>
          </div>
          {isDefault ? (
            <Badge variant="secondary">Default</Badge>
          ) : (
            <Button type="button" variant="outline" size="xs" onClick={onSetDefault}>
              Make default
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function GitAuthorizationRow({
  options,
  privateRepoIds,
  value,
  onChange,
  onConnect,
}: {
  options: ProposalGitAuthorizationOption[];
  privateRepoIds: string[];
  value: string;
  onChange: (grantId: string) => void;
  onConnect: () => void;
}) {
  const compatible = useMemo(
    () =>
      options.filter((option) =>
        privateRepoIds.every((repoId) => option.repositoryIds.includes(repoId)),
      ),
    [options, privateRepoIds],
  );

  const groups = useMemo(
    () => [
      {
        id: "git-grants",
        label: "Authorized GitHub accounts",
        options: compatible.map((option) => ({
          key: option.grantId,
          value: option.grantId,
          label: `${option.login} · ${option.connectionName}`,
          searchText: `${option.login} ${option.connectionName}`,
        })),
      },
    ],
    [compatible],
  );

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">GitHub account for private repos</span>
      </div>
      <SearchableSelect
        value={value}
        groups={groups}
        onValueChange={(next) => onChange(next)}
        placeholder="Choose GitHub connection"
        searchPlaceholder="Search GitHub connections…"
        emptyMessage="No single connection covers all selected private repos."
        triggerAriaLabel="GitHub account for private repositories"
        triggerClassName="h-8 text-xs"
        createItem={{
          render: () => (
            <>
              <Plus className="size-3.5" />
              Connect another GitHub account
            </>
          ),
          onSelect: onConnect,
        }}
      />
      <p className="text-xs text-muted-foreground">
        Allows this cloud environment to prepare private repositories for the project until revoked.
      </p>
    </div>
  );
}

export function ChatsPickerBody({
  chats,
  initialSelectedIds,
  onCancel,
  onConfirm,
}: {
  chats: ProposalChatItem[];
  initialSelectedIds: string[];
  onCancel: () => void;
  onConfirm: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const listScrollRef = usePortalScrollUnlock<HTMLDivElement>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialSelectedIds));

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) return chats;
    return chats.filter((chat) =>
      fuzzyTextMatchesQuery(`${chat.title} ${chat.identifier ?? ""} ${chat.agentName}`, trimmed),
    );
  }, [chats, query]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2 rounded-md border border-input bg-transparent px-3 focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          type="text"
          aria-label="Search chats"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search chats and tasks…"
          autoFocus
          className="h-9 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>

      <div ref={listScrollRef} className="min-h-0 max-h-72 flex-1 overflow-y-auto overscroll-contain touch-pan-y rounded-lg border border-border">
        {filtered.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">No matching chats or tasks.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {filtered.map((chat) => {
              const checked = selected.has(chat.id);
              return (
                <label
                  key={chat.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors",
                    uiStyle("hover:bg-accent/50", "hover:bg-muted"),
                    checked && uiStyle("bg-accent/40", "bg-selected/60"),
                  )}
                >
                  <Checkbox
                    checked={checked}
                    onCheckedChange={() => toggle(chat.id)}
                    aria-label={chat.title}
                  />
                  <ChatKindIcon kind={chat.kind} className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-foreground">{chat.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{chat.updatedLabel}</span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        When you create the project, selected chats and tasks move into it as project threads.
      </p>

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" onClick={() => onConfirm([...selected])}>
          {selected.size > 0 ? `Add (${selected.size})` : "Add"}
        </Button>
      </div>
    </div>
  );
}

export function ArtifactsPickerBody({
  artifacts,
  initialSelectedIds,
  onCancel,
  onConfirm,
  onAddLink,
}: {
  artifacts: ProposalArtifactItem[];
  initialSelectedIds: string[];
  onCancel: () => void;
  onConfirm: (ids: string[]) => void;
  onAddLink?: (url: string) => void;
}) {
  const [query, setQuery] = useState("");
  const listScrollRef = usePortalScrollUnlock<HTMLDivElement>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialSelectedIds));

  const trimmed = query.trim();
  const looksLikeUrl = /^https?:\/\/\S+$/i.test(trimmed);

  const filtered = useMemo(() => {
    if (!trimmed) return artifacts;
    return artifacts.filter((artifact) =>
      fuzzyTextMatchesQuery(`${artifact.title} ${artifact.kindLabel}`, trimmed),
    );
  }, [artifacts, trimmed]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2 rounded-md border border-input bg-transparent px-3 focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          type="text"
          aria-label="Search artifacts or paste a link"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search artifacts or paste a link"
          autoFocus
          className="h-9 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>

      {looksLikeUrl && onAddLink && (
        <button
          type="button"
          onClick={() => {
            onAddLink(trimmed);
            setQuery("");
          }}
          className={cn(
            "flex items-center gap-2.5 rounded-lg border border-border px-3 py-2.5 text-left text-sm transition-colors",
            uiStyle("hover:bg-accent", "hover:bg-muted"),
          )}
        >
          <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            Add link: <span className="font-medium text-foreground">{trimmed}</span>
          </span>
          <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      )}

      <div ref={listScrollRef} className="min-h-0 max-h-72 flex-1 overflow-y-auto overscroll-contain touch-pan-y rounded-lg border border-border">
        {filtered.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">No matching artifacts.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {filtered.map((artifact) => {
              const checked = selected.has(artifact.id);
              return (
                <label
                  key={artifact.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors",
                    uiStyle("hover:bg-accent/50", "hover:bg-muted"),
                    checked && uiStyle("bg-accent/40", "bg-selected/60"),
                  )}
                >
                  <Checkbox
                    checked={checked}
                    onCheckedChange={() => toggle(artifact.id)}
                    aria-label={artifact.title}
                  />
                  <ArtifactKindIcon kind={artifact.kind} className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-foreground">{artifact.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{artifact.kindLabel}</span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" onClick={() => onConfirm([...selected])}>
          {selected.size > 0 ? `Add (${selected.size})` : "Add"}
        </Button>
      </div>
    </div>
  );
}
