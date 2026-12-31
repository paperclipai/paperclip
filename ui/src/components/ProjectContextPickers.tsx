import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import type {
  CompanyArtifactPickerItem,
  CompactIssue,
  ProjectContextArtifactLinkInput,
  ProjectRepository,
} from "@paperclipai/shared";
import {
  Check,
  Code2,
  FileCode2,
  FileImage,
  FileText,
  Film,
  GitBranch,
  Layers,
  LockKeyhole,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
} from "lucide-react";
import { agentChatsApi, type AgentChatPickerItem } from "@/api/agentChats";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { GithubIcon } from "@/components/icons/github-icon";
import { usePortalScrollUnlock } from "@/components/ProjectIconColorPicker";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";
import {
  prepareProjectRepository,
  rankBySearchScore,
  scoreFuzzyTextFields,
  scorePreparedProjectRepository,
} from "@/lib/searchable-select";
import { uiStyle } from "@/lib/ui-refresh";
import { cn, relativeTime } from "@/lib/utils";

const PICKER_PAGE_SIZE = 50;
const REPO_INITIAL_VISIBLE = 60;

function useDebouncedSearch(value: string, delayMs = 150): string {
  const trimmed = value.trim();
  const [debounced, setDebounced] = useState(trimmed);

  useEffect(() => {
    if (!trimmed) {
      setDebounced("");
      return;
    }
    const timer = window.setTimeout(() => setDebounced(trimmed), delayMs);
    return () => window.clearTimeout(timer);
  }, [trimmed, delayMs]);

  return debounced;
}

export type RepoPickerState = "ready" | "disconnected" | "loading" | "empty" | "error";

export interface SelectedChatContext {
  id: string;
  title: string;
  scope: string;
  identifier: string | null;
}

export interface SelectedArtifactContext extends ProjectContextArtifactLinkInput {
  key: string;
  title: string;
}

export function extractArtifactSourceId(
  artifact: Pick<CompanyArtifactPickerItem, "id" | "source">,
): string {
  const prefix = `${artifact.source}:`;
  return artifact.id.startsWith(prefix) ? artifact.id.slice(prefix.length) : artifact.id;
}

export function toSelectedArtifactContext(
  artifact: Pick<CompanyArtifactPickerItem, "id" | "source" | "title" | "mediaKind" | "href" | "issue">,
): SelectedArtifactContext {
  const sourceId = extractArtifactSourceId(artifact);
  return {
    key: `${artifact.source}:${sourceId}`,
    source: artifact.source,
    sourceId,
    issueId: artifact.issue.id,
    title: artifact.title,
    mediaKind: artifact.mediaKind,
    href: artifact.href,
  };
}

export function ArtifactMediaIcon({
  mediaKind,
  className,
}: {
  mediaKind?: string | null;
  className?: string;
}) {
  switch (mediaKind) {
    case "image":
      return <FileImage className={className} aria-hidden="true" />;
    case "video":
      return <Film className={className} aria-hidden="true" />;
    case "text":
      return <FileCode2 className={className} aria-hidden="true" />;
    case "document":
      return <FileText className={className} aria-hidden="true" />;
    default:
      return <Layers className={className} aria-hidden="true" />;
  }
}

export function ChatItemIcon({ scope, className }: { scope?: string | null; className?: string }) {
  return scope === "agent_conversation"
    ? <MessageCircle className={className} aria-hidden="true" />
    : <Code2 className={className} aria-hidden="true" />;
}

export function ProjectRepositorySearchList({
  available,
  selectedIds,
  state,
  failedConnectionCount,
  onToggleRepo,
  onConnectGitHub,
  onRefresh,
  refreshing,
  onRetry,
  onDone,
  closeOnSelect = false,
}: {
  available: ProjectRepository[];
  selectedIds: Set<string>;
  state: RepoPickerState;
  failedConnectionCount?: number;
  onToggleRepo: (repo: ProjectRepository) => void;
  onConnectGitHub: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  onRetry: () => void;
  onDone?: () => void;
  closeOnSelect?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [visibleUnselectedLimit, setVisibleUnselectedLimit] = useState(REPO_INITIAL_VISIBLE);
  const listScrollRef = usePortalScrollUnlock<HTMLDivElement>();

  const searchableRepos = useMemo(
    () =>
      available.map((repo) => ({
        repo,
        prepared: prepareProjectRepository(repo),
      })),
    [available],
  );

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    const ranked = trimmed
      ? rankBySearchScore(searchableRepos, (entry) => scorePreparedProjectRepository(entry.prepared, trimmed))
      : searchableRepos;
    const selected: ProjectRepository[] = [];
    const unselected: ProjectRepository[] = [];
    for (const entry of ranked) {
      if (selectedIds.has(entry.repo.id)) {
        selected.push(entry.repo);
      } else {
        unselected.push(entry.repo);
      }
    }
    return { selected, unselected };
  }, [searchableRepos, query, selectedIds]);

  const visibleUnselected = useMemo(
    () => filtered.unselected.slice(0, visibleUnselectedLimit),
    [filtered.unselected, visibleUnselectedLimit],
  );
  const remainingUnselectedCount = filtered.unselected.length - visibleUnselected.length;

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
      <div className="flex items-center gap-1.5 border-b border-border px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-input bg-transparent px-2.5 focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            type="text"
            aria-label="Search all repositories"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setVisibleUnselectedLimit(REPO_INITIAL_VISIBLE);
            }}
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

      {state === "ready" && (failedConnectionCount ?? 0) > 0 && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <span>Some GitHub connections could not load. Reconnect them in Apps or try again.</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={refreshing}
            onClick={onRetry}
          >
            Try again
          </Button>
        </div>
      )}

      <div
        ref={listScrollRef}
        role="listbox"
        aria-label="Available repositories"
        aria-multiselectable="true"
        className="min-h-0 max-h-64 flex-1 overflow-y-auto overscroll-contain touch-pan-y p-1"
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
              <RepoOptionRow
                key={repo.id}
                repo={repo}
                selected
                onToggle={() => {
                  onToggleRepo(repo);
                  if (closeOnSelect) onDone?.();
                }}
              />
            ))}
            {filtered.selected.length > 0 && filtered.unselected.length > 0 && (
              <div className="my-1 border-t border-border" role="separator" />
            )}
            {visibleUnselected.map((repo) => (
              <RepoOptionRow
                key={repo.id}
                repo={repo}
                selected={false}
                onToggle={() => {
                  onToggleRepo(repo);
                  if (closeOnSelect) onDone?.();
                }}
              />
            ))}
            {remainingUnselectedCount > 0 && (
              <div className="p-1.5 text-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full text-xs text-muted-foreground"
                  onClick={() => setVisibleUnselectedLimit((prev) => prev + REPO_INITIAL_VISIBLE)}
                >
                  Show more ({remainingUnselectedCount} remaining)
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border px-2 py-2">
        <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={onConnectGitHub}>
          <Plus className="size-3.5" />
          Connect GitHub account
        </Button>
        {onDone && !closeOnSelect && (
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
  repo: ProjectRepository;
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
      {repo.private && (
        <LockKeyhole className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private repository" />
      )}
      <Check
        className={cn("size-4 shrink-0 text-foreground transition-opacity", selected ? "opacity-100" : "opacity-0")}
        aria-hidden="true"
      />
    </button>
  );
}

export function ProjectRepoConfigFields({
  repo,
  baseRef,
  isDefault,
  canSetDefault,
  onChangeBaseRef,
  onSetDefault,
}: {
  repo: ProjectRepository;
  baseRef: string;
  isDefault: boolean;
  canSetDefault: boolean;
  onChangeBaseRef: (branch: string) => void;
  onSetDefault: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{repo.fullName}</p>
          {repo.connections.length > 0 && (
            <p className="truncate text-xs text-muted-foreground">{repo.connections.join(" · ")}</p>
          )}
        </div>
        {repo.private && (
          <LockKeyhole className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private repository" />
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`repo-base-ref-${repo.id}`} className="text-xs font-medium text-muted-foreground">
          Base branch (optional)
        </label>
        <Input
          id={`repo-base-ref-${repo.id}`}
          type="text"
          value={baseRef}
          onChange={(event) => onChangeBaseRef(event.target.value)}
          placeholder="Repository default"
          className="h-8 font-mono text-xs"
        />
      </div>

      {canSetDefault && (
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5">
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">Default task worktree</p>
            <p className="text-xs text-muted-foreground">Used first when tasks start in this project.</p>
          </div>
          {isDefault ? (
            <span className="text-xs font-medium text-muted-foreground">Default</span>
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

type ChatPickerCandidate = {
  id: string;
  title: string;
  scope: string;
  identifier: string | null;
  updatedAt: Date | string;
  updatedAtMs: number;
};

export function ProjectChatsPickerDialog({
  open,
  onOpenChange,
  companyId,
  initialSelected,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  initialSelected: SelectedChatContext[];
  onConfirm: (selected: SelectedChatContext[]) => void;
}) {
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedSearch(query);
  const [selectedMap, setSelectedMap] = useState<Map<string, SelectedChatContext>>(
    () => new Map(initialSelected.map((item) => [item.id, item])),
  );
  const listScrollRef = usePortalScrollUnlock<HTMLDivElement>();

  const chatsQuery = useInfiniteQuery({
    queryKey: ["project-context-picker-chats", companyId, debouncedQuery],
    queryFn: ({ pageParam, signal }) =>
      agentChatsApi.listPicker(
        companyId,
        { q: debouncedQuery || undefined, limit: PICKER_PAGE_SIZE, offset: pageParam },
        { signal },
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.hasMore ? allPages.length * PICKER_PAGE_SIZE : undefined,
    enabled: open && Boolean(companyId),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const issuesQuery = useInfiniteQuery({
    queryKey: ["project-context-picker-issues", companyId, debouncedQuery],
    queryFn: ({ pageParam, signal }) =>
      issuesApi.listCompact(
        companyId,
        { q: debouncedQuery || undefined, limit: PICKER_PAGE_SIZE, offset: pageParam },
        { signal },
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length >= PICKER_PAGE_SIZE ? allPages.length * PICKER_PAGE_SIZE : undefined,
    enabled: open && Boolean(companyId),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const candidates = useMemo<ChatPickerCandidate[]>(() => {
    const byId = new Map<string, ChatPickerCandidate>();
    const push = (
      item: Pick<AgentChatPickerItem | CompactIssue, "id" | "title" | "scope" | "identifier" | "updatedAt">,
    ) => {
      if (!byId.has(item.id)) {
        const updatedAtMs = new Date(item.updatedAt).getTime();
        byId.set(item.id, {
          id: item.id,
          title: item.title,
          scope: item.scope ?? "board",
          identifier: item.identifier ?? null,
          updatedAt: item.updatedAt,
          updatedAtMs: Number.isNaN(updatedAtMs) ? 0 : updatedAtMs,
        });
      }
    };
    for (const page of chatsQuery.data?.pages ?? []) {
      for (const chat of page.items) push(chat);
    }
    for (const page of issuesQuery.data?.pages ?? []) {
      for (const issue of page) push(issue);
    }
    return [...byId.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }, [chatsQuery.data?.pages, issuesQuery.data?.pages]);

  const isServerSettled =
    query.trim() === debouncedQuery && !chatsQuery.isPlaceholderData && !issuesQuery.isPlaceholderData;

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) return candidates;
    return rankBySearchScore(
      candidates,
      (item) =>
        scoreFuzzyTextFields(
          [
            { text: item.title, weight: 0 },
            { text: item.identifier, weight: 5 },
          ],
          trimmed,
        ),
      { keepUnmatched: isServerSettled },
    );
  }, [candidates, isServerSettled, query]);

  const hasData = chatsQuery.data !== undefined || issuesQuery.data !== undefined;
  const loading = !hasData && (chatsQuery.isPending || issuesQuery.isPending);
  const error = !hasData && chatsQuery.error && issuesQuery.error ? chatsQuery.error : null;
  const chatsSourceError = !error && chatsQuery.error ? chatsQuery.error : null;
  const issuesSourceError = !error && issuesQuery.error ? issuesQuery.error : null;
  const hasPartialError = Boolean(chatsSourceError || issuesSourceError);
  const hasMore = Boolean(chatsQuery.hasNextPage || issuesQuery.hasNextPage);
  const loadingMore = chatsQuery.isFetchingNextPage || issuesQuery.isFetchingNextPage;

  const toggle = (item: ChatPickerCandidate) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) {
        next.delete(item.id);
      } else {
        next.set(item.id, {
          id: item.id,
          title: item.title,
          scope: item.scope,
          identifier: item.identifier,
        });
      }
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-5">
          <DialogTitle className="text-lg font-semibold">Add chats</DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close add chats"
            onClick={() => onOpenChange(false)}
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-5 pb-5">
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

          <div
            ref={listScrollRef}
            className="min-h-0 max-h-72 flex-1 overflow-y-auto overscroll-contain touch-pan-y rounded-lg border border-border"
          >
            {loading ? (
              <p role="status" className="px-4 py-8 text-center text-sm text-muted-foreground">
                Loading chats and tasks…
              </p>
            ) : error ? (
              <div className="p-4">
                <QueryErrorState
                  size="inline"
                  error={error}
                  action="load chats and tasks"
                  onRetry={() => {
                    void chatsQuery.refetch();
                    void issuesQuery.refetch();
                  }}
                  retrying={chatsQuery.isFetching || issuesQuery.isFetching}
                />
              </div>
            ) : filtered.length === 0 && !hasMore && !hasPartialError ? (
              <p className="px-4 py-8 text-center text-sm text-muted-foreground">
                No matching chats or tasks.
              </p>
            ) : (
              <div className="divide-y divide-border/60">
                {chatsSourceError && (
                  <div className="p-3">
                    <QueryErrorState
                      size="inline"
                      error={chatsSourceError}
                      action={chatsQuery.isFetchNextPageError ? "load more chats" : "load chats"}
                      onRetry={() => {
                        void (chatsQuery.isFetchNextPageError
                          ? chatsQuery.fetchNextPage()
                          : chatsQuery.refetch());
                      }}
                      retrying={chatsQuery.isFetching}
                    />
                  </div>
                )}
                {issuesSourceError && (
                  <div className="p-3">
                    <QueryErrorState
                      size="inline"
                      error={issuesSourceError}
                      action={issuesQuery.isFetchNextPageError ? "load more tasks" : "load tasks"}
                      onRetry={() => {
                        void (issuesQuery.isFetchNextPageError
                          ? issuesQuery.fetchNextPage()
                          : issuesQuery.refetch());
                      }}
                      retrying={issuesQuery.isFetching}
                    />
                  </div>
                )}
                {filtered.length === 0 && hasMore && (
                  <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                    No matching chats or tasks in the loaded range.
                  </p>
                )}
                {filtered.map((item) => {
                  const checked = selectedMap.has(item.id);
                  return (
                    <label
                      key={item.id}
                      className={cn(
                        "flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors",
                        uiStyle("hover:bg-accent/50", "hover:bg-muted"),
                        checked && uiStyle("bg-accent/40", "bg-selected/60"),
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggle(item)}
                        aria-label={item.title}
                      />
                      <ChatItemIcon scope={item.scope} className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {relativeTime(item.updatedAt)}
                      </span>
                    </label>
                  );
                })}
                {hasMore && (
                  <div className="p-2 text-center">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={loadingMore}
                      className="w-full text-xs text-muted-foreground"
                      onClick={() => {
                        if (chatsQuery.hasNextPage) void chatsQuery.fetchNextPage();
                        if (issuesQuery.hasNextPage) void issuesQuery.fetchNextPage();
                      }}
                    >
                      {loadingMore ? "Loading more…" : "Show more"}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                onConfirm([...selectedMap.values()]);
                onOpenChange(false);
              }}
            >
              {selectedMap.size > 0 ? `Add (${selectedMap.size})` : "Add"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectArtifactsPickerDialog({
  open,
  onOpenChange,
  companyId,
  initialSelected,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  initialSelected: SelectedArtifactContext[];
  onConfirm: (selected: SelectedArtifactContext[]) => void;
}) {
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedSearch(query);
  const [selectedMap, setSelectedMap] = useState<Map<string, SelectedArtifactContext>>(
    () => new Map(initialSelected.map((item) => [item.key, item])),
  );
  const listScrollRef = usePortalScrollUnlock<HTMLDivElement>();

  const artifactsQuery = useInfiniteQuery({
    queryKey: [queryKeys.projects.all(companyId), "context-picker-artifacts", debouncedQuery],
    queryFn: ({ pageParam, signal }) =>
      artifactsApi.listPicker(
        companyId,
        { q: debouncedQuery || undefined, limit: PICKER_PAGE_SIZE, cursor: pageParam },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: open && Boolean(companyId),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const loadedArtifacts = useMemo(() => {
    const byId = new Map<
      string,
      { artifact: CompanyArtifactPickerItem; mapped: SelectedArtifactContext }
    >();
    for (const page of artifactsQuery.data?.pages ?? []) {
      for (const artifact of page.items) {
        if (!byId.has(artifact.id)) {
          byId.set(artifact.id, {
            artifact,
            mapped: toSelectedArtifactContext(artifact),
          });
        }
      }
    }
    return [...byId.values()];
  }, [artifactsQuery.data?.pages]);

  const isServerSettled = query.trim() === debouncedQuery && !artifactsQuery.isPlaceholderData;

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) return loadedArtifacts;
    return rankBySearchScore(
      loadedArtifacts,
      (entry) =>
        scoreFuzzyTextFields(
          [
            { text: entry.artifact.title, weight: 0 },
            { text: entry.artifact.issue.identifier, weight: 10 },
            { text: entry.artifact.issue.title, weight: 20 },
            { text: entry.artifact.mediaKind, weight: 30 },
          ],
          trimmed,
        ),
      { keepUnmatched: isServerSettled },
    );
  }, [isServerSettled, loadedArtifacts, query]);

  const hasData = artifactsQuery.data !== undefined;
  const loading = !hasData && artifactsQuery.isPending;
  const error = !hasData && artifactsQuery.error ? artifactsQuery.error : null;
  const refreshOrPageError = hasData && artifactsQuery.error ? artifactsQuery.error : null;

  const toggle = (mapped: SelectedArtifactContext) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(mapped.key)) {
        next.delete(mapped.key);
      } else {
        next.set(mapped.key, mapped);
      }
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-5">
          <DialogTitle className="text-lg font-semibold">Add an artifact</DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close add artifact"
            onClick={() => onOpenChange(false)}
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-5 pb-5">
          <div className="flex items-center gap-2 rounded-md border border-input bg-transparent px-3 focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              type="text"
              aria-label="Search artifacts"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search artifacts…"
              autoFocus
              className="h-9 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>

          <div
            ref={listScrollRef}
            className="min-h-0 max-h-72 flex-1 overflow-y-auto overscroll-contain touch-pan-y rounded-lg border border-border"
          >
            {loading ? (
              <p role="status" className="px-4 py-8 text-center text-sm text-muted-foreground">
                Loading artifacts…
              </p>
            ) : error ? (
              <div className="p-4">
                <QueryErrorState
                  size="inline"
                  error={error}
                  action="load artifacts"
                  onRetry={() => {
                    void artifactsQuery.refetch();
                  }}
                  retrying={artifactsQuery.isFetching}
                />
              </div>
            ) : filtered.length === 0 && !artifactsQuery.hasNextPage && !refreshOrPageError ? (
              <p className="px-4 py-8 text-center text-sm text-muted-foreground">
                No matching artifacts.
              </p>
            ) : (
              <div className="divide-y divide-border/60">
                {refreshOrPageError && (
                  <div className="p-3">
                    <QueryErrorState
                      size="inline"
                      error={refreshOrPageError}
                      action={
                        artifactsQuery.isFetchNextPageError
                          ? "load more artifacts"
                          : "load artifacts"
                      }
                      onRetry={() => {
                        void (artifactsQuery.isFetchNextPageError
                          ? artifactsQuery.fetchNextPage()
                          : artifactsQuery.refetch());
                      }}
                      retrying={artifactsQuery.isFetching}
                    />
                  </div>
                )}
                {filtered.length === 0 && artifactsQuery.hasNextPage && (
                  <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                    No matching artifacts in the loaded range.
                  </p>
                )}
                {filtered.map(({ artifact, mapped }) => {
                  const checked = selectedMap.has(mapped.key);
                  return (
                    <label
                      key={mapped.key}
                      className={cn(
                        "flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm transition-colors",
                        uiStyle("hover:bg-accent/50", "hover:bg-muted"),
                        checked && uiStyle("bg-accent/40", "bg-selected/60"),
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggle(mapped)}
                        aria-label={artifact.title}
                      />
                      <ArtifactMediaIcon
                        mediaKind={artifact.mediaKind}
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1 truncate text-foreground">{artifact.title}</span>
                    </label>
                  );
                })}
                {artifactsQuery.hasNextPage && (
                  <div className="p-2 text-center">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={artifactsQuery.isFetchingNextPage}
                      className="w-full text-xs text-muted-foreground"
                      onClick={() => void artifactsQuery.fetchNextPage()}
                    >
                      {artifactsQuery.isFetchingNextPage ? "Loading more…" : "Show more"}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                onConfirm([...selectedMap.values()]);
                onOpenChange(false);
              }}
            >
              {selectedMap.size > 0 ? `Add (${selectedMap.size})` : "Add"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
