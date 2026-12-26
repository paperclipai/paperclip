import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { Project, ProjectContextInput, ProjectContextItem } from "@paperclipai/shared";
import {
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  Folder as FolderIcon,
  FolderUp,
  Layers,
  Loader2,
  MessageCircle,
  Plus,
  X,
} from "lucide-react";
import { describeError } from "@/api/errors";
import { projectsApi } from "@/api/projects";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import {
  ArtifactMediaIcon,
  ChatItemIcon,
  ProjectArtifactsPickerDialog,
  ProjectChatsPickerDialog,
  type SelectedArtifactContext,
  type SelectedChatContext,
} from "./ProjectContextPickers";
import { QueryErrorState } from "./QueryView";

const CONTEXT_PAGE_SIZE = 50;
const MAX_CONTEXT_FILES_PER_BATCH = 200;
const MAX_CONTEXT_LINKS_PER_BATCH = 100;
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

type DisplayContextRow =
  | {
      key: string;
      kind: "folder";
      folderName: string;
      items: ProjectContextItem[];
    }
  | {
      key: string;
      kind: "item";
      item: ProjectContextItem;
    };

function buildDisplayRows(items: ProjectContextItem[]): DisplayContextRow[] {
  const rows: DisplayContextRow[] = [];
  const folderGroups = new Map<string, ProjectContextItem[]>();

  for (const item of items) {
    const folderName =
      item.kind === "file" && item.relativePath && item.relativePath.includes("/")
        ? `${item.relativePath.split("/")[0]}/`
        : null;
    if (folderName) {
      let list = folderGroups.get(folderName);
      if (!list) {
        list = [];
        folderGroups.set(folderName, list);
        rows.push({ key: `folder:${folderName}`, kind: "folder", folderName, items: list });
      }
      list.push(item);
    } else {
      rows.push({ key: item.id, kind: "item", item });
    }
  }
  return rows;
}

export function ProjectContextSection({
  project,
  canEdit = true,
}: {
  project: Project;
  canEdit?: boolean;
}) {
  const queryClient = useQueryClient();
  const [menuOpen, setMenuOpen] = useState(false);
  const [chatsDialogOpen, setChatsDialogOpen] = useState(false);
  const [artifactsDialogOpen, setArtifactsDialogOpen] = useState(false);
  const [chatsPickerSnapshot, setChatsPickerSnapshot] = useState<{
    initial: SelectedChatContext[];
    itemIdByIssueId: Map<string, string>;
  } | null>(null);
  const [artifactsPickerSnapshot, setArtifactsPickerSnapshot] = useState<{
    initial: SelectedArtifactContext[];
    itemIdByKey: Map<string, string>;
  } | null>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const toggleFolder = (folderKey: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderKey)) {
        next.delete(folderKey);
      } else {
        next.add(folderKey);
      }
      return next;
    });
  };

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute("webkitdirectory", "");
      folderInputRef.current.setAttribute("directory", "");
    }
  }, []);

  const contextQuery = useInfiniteQuery({
    queryKey: queryKeys.projects.context(project.id),
    queryFn: ({ pageParam, signal }) =>
      projectsApi.listContextPage(
        project.id,
        { limit: CONTEXT_PAGE_SIZE, offset: pageParam },
        project.companyId,
        { signal },
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? (lastPage.nextOffset ?? undefined) : undefined,
    enabled: Boolean(project.id),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const items = useMemo<ProjectContextItem[]>(() => {
    const byId = new Map<string, ProjectContextItem>();
    for (const page of contextQuery.data?.pages ?? []) {
      for (const item of page.items) {
        if (!byId.has(item.id)) {
          byId.set(item.id, item);
        }
      }
    }
    return [...byId.values()];
  }, [contextQuery.data?.pages]);
  const displayRows = useMemo(() => buildDisplayRows(items), [items]);
  const hasLoadedContext = contextQuery.data !== undefined;
  const contextLoading = !hasLoadedContext && contextQuery.isPending;
  const contextError = !hasLoadedContext && contextQuery.error ? contextQuery.error : null;
  const contextRefreshOrPageError = hasLoadedContext && contextQuery.error ? contextQuery.error : null;

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects.context(project.id) });
  };

  const syncLinksMutation = useMutation({
    mutationFn: async (input: {
      add?: ProjectContextInput | null;
      removeItemIds?: string[];
    }) => {
      const addFiles = input.add?.fileUploads ?? [];
      const addChats = input.add?.chatIssueIds ?? [];
      const addArtifacts = input.add?.artifacts ?? [];

      for (let i = 0; i < addFiles.length; i += MAX_CONTEXT_FILES_PER_BATCH) {
        await projectsApi.addContextLinks(
          project.id,
          { fileUploads: addFiles.slice(i, i + MAX_CONTEXT_FILES_PER_BATCH) },
          project.companyId,
        );
      }
      for (let i = 0; i < addChats.length; i += MAX_CONTEXT_LINKS_PER_BATCH) {
        await projectsApi.addContextLinks(
          project.id,
          { chatIssueIds: addChats.slice(i, i + MAX_CONTEXT_LINKS_PER_BATCH) },
          project.companyId,
        );
      }
      for (let i = 0; i < addArtifacts.length; i += MAX_CONTEXT_LINKS_PER_BATCH) {
        await projectsApi.addContextLinks(
          project.id,
          { artifacts: addArtifacts.slice(i, i + MAX_CONTEXT_LINKS_PER_BATCH) },
          project.companyId,
        );
      }

      const removeIds = input.removeItemIds ?? [];
      for (const itemId of removeIds) {
        await projectsApi.removeContextItem(project.id, itemId, project.companyId);
      }
    },
    onSettled: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(project.companyId) });
    },
  });

  const removeItemsMutation = useMutation({
    mutationFn: async (itemIds: string[]) => {
      for (const itemId of itemIds) {
        await projectsApi.removeContextItem(project.id, itemId, project.companyId);
      }
    },
    onSettled: invalidate,
  });

  const removeFolderMutation = useMutation({
    mutationFn: async (folderName: string) =>
      projectsApi.removeContextFolder(
        project.id,
        folderName.replace(/^\/+|\/+$/g, ""),
        project.companyId,
      ),
    onSettled: invalidate,
  });

  async function uploadFiles(files: File[], useRelativePath: boolean) {
    if (!files.length) return;
    setUploadError(null);
    setUploading(true);
    try {
      for (const file of files) {
        const rel = useRelativePath
          ? (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
          : file.name;
        await projectsApi.uploadProjectContextFile(project.id, file, rel, project.companyId);
      }
    } catch (err) {
      setUploadError(describeError(err).body);
    } finally {
      invalidate();
      setUploading(false);
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void uploadFiles(files, false);
  }

  function handleFolderChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void uploadFiles(files, true);
  }

  const initialChats = useMemo<SelectedChatContext[]>(
    () =>
      items
        .filter((item) => item.kind === "chat" && item.issueId)
        .map((item) => ({
          id: item.issueId!,
          title: item.title,
          scope: item.issueScope ?? "board",
          identifier: item.issueIdentifier ?? null,
        })),
    [items],
  );

  const initialArtifacts = useMemo<SelectedArtifactContext[]>(
    () =>
      items
        .filter((item) => item.kind === "artifact" && item.artifactSource && item.artifactSourceId && item.issueId)
        .map((item) => ({
          key: `${item.artifactSource}:${item.artifactSourceId}`,
          source: item.artifactSource!,
          sourceId: item.artifactSourceId!,
          issueId: item.issueId!,
          title: item.title,
          mediaKind: item.mediaKind,
          href: item.href,
        })),
    [items],
  );

  const busy =
    uploading ||
    syncLinksMutation.isPending ||
    removeItemsMutation.isPending ||
    removeFolderMutation.isPending;

  return (
    <section aria-label="Project context" className="flex min-w-0 flex-col gap-3 py-4">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="sr-only"
        aria-label="Upload project context files"
        onChange={handleFileChange}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="sr-only"
        aria-label="Upload project context folder"
        onChange={handleFolderChange}
      />

      <div className="rounded-lg border border-border bg-card/50">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
          <span className="text-sm font-medium text-foreground">Context</span>

          {canEdit && (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  aria-label="Add project context"
                  title="Add context"
                >
                  {uploading ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Plus className="size-4" />
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem
                  onSelect={() => {
                    setMenuOpen(false);
                    const itemIdByIssueId = new Map<string, string>();
                    for (const item of items) {
                      if (item.kind === "chat" && item.issueId) {
                        itemIdByIssueId.set(item.issueId, item.id);
                      }
                    }
                    setChatsPickerSnapshot({ initial: initialChats, itemIdByIssueId });
                    setChatsDialogOpen(true);
                  }}
                >
                  <MessageCircle className="size-4" />
                  Add chats
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    setMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                >
                  <FileIcon className="size-4" />
                  Upload files
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    setMenuOpen(false);
                    folderInputRef.current?.click();
                  }}
                >
                  <FolderUp className="size-4" />
                  Upload folder
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    setMenuOpen(false);
                    const itemIdByKey = new Map<string, string>();
                    for (const item of items) {
                      if (item.kind === "artifact" && item.artifactSource && item.artifactSourceId) {
                        itemIdByKey.set(`${item.artifactSource}:${item.artifactSourceId}`, item.id);
                      }
                    }
                    setArtifactsPickerSnapshot({ initial: initialArtifacts, itemIdByKey });
                    setArtifactsDialogOpen(true);
                  }}
                >
                  <Layers className="size-4" />
                  Add artifact
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <div className="border-t border-border/70">
          {contextLoading ? (
            <p role="status" className="px-3.5 py-3 text-xs text-muted-foreground">
              Loading context…
            </p>
          ) : contextError ? (
            <div className="p-3.5">
              <QueryErrorState
                size="inline"
                error={contextError}
                action="load project context"
                onRetry={() => {
                  void contextQuery.refetch();
                }}
                retrying={contextQuery.isFetching}
              />
            </div>
          ) : displayRows.length === 0 && !contextQuery.hasNextPage && !contextRefreshOrPageError ? (
            <p className="px-3.5 py-3 text-xs text-muted-foreground">
              No files, chats, or artifacts attached yet.
            </p>
          ) : (
            <div className="divide-y divide-border/70">
              {contextRefreshOrPageError && (
                <div className="p-3.5">
                  <QueryErrorState
                    size="inline"
                    error={contextRefreshOrPageError}
                    action={
                      contextQuery.isFetchNextPageError
                        ? "load more project context"
                        : "load project context"
                    }
                    onRetry={() => {
                      void (contextQuery.isFetchNextPageError
                        ? contextQuery.fetchNextPage()
                        : contextQuery.refetch());
                    }}
                    retrying={contextQuery.isFetching}
                  />
                </div>
              )}
              {displayRows.length === 0 && contextQuery.hasNextPage && (
                <p className="px-3.5 py-3 text-xs text-muted-foreground">
                  No visible context items in the loaded range.
                </p>
              )}
              {displayRows.map((row) => {
                if (row.kind === "folder") {
                  const expanded = expandedFolders.has(row.key);
                  return (
                    <div key={row.key}>
                      <div className="flex items-center gap-2 px-3.5 py-2.5">
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={`${expanded ? "Collapse" : "Expand"} ${row.folderName}`}
                          onClick={() => toggleFolder(row.key)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none hover:underline focus-visible:underline"
                        >
                          {expanded ? (
                            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          )}
                          <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                            {row.folderName}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {row.items.length} {row.items.length === 1 ? "file" : "files"}
                          </span>
                        </button>
                        {canEdit && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={busy}
                            aria-label={`Remove ${row.folderName}`}
                            onClick={() => removeFolderMutation.mutate(row.folderName)}
                          >
                            <X className="size-3.5" />
                          </Button>
                        )}
                      </div>
                      {expanded && (
                        <div className="divide-y divide-border/50 border-t border-border/50 bg-muted/20">
                          {row.items.map((fileItem) => {
                            const nestedLabel =
                              fileItem.relativePath && fileItem.relativePath.startsWith(row.folderName)
                                ? fileItem.relativePath.slice(row.folderName.length) || fileItem.title
                                : fileItem.title;
                            return (
                              <div
                                key={fileItem.id}
                                className="flex items-center gap-2.5 py-2 pl-9 pr-3.5"
                              >
                                <FileIcon
                                  className="size-3.5 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                                {fileItem.contentPath ? (
                                  <a
                                    href={fileItem.contentPath}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="min-w-0 flex-1 truncate text-sm text-foreground hover:underline"
                                    title={fileItem.relativePath ?? fileItem.title}
                                  >
                                    {nestedLabel}
                                  </a>
                                ) : (
                                  <span
                                    className="min-w-0 flex-1 truncate text-sm text-foreground"
                                    title={fileItem.relativePath ?? fileItem.title}
                                  >
                                    {nestedLabel}
                                  </span>
                                )}
                                {canEdit && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    disabled={busy}
                                    aria-label={`Remove ${fileItem.relativePath ?? fileItem.title}`}
                                    onClick={() => removeItemsMutation.mutate([fileItem.id])}
                                  >
                                    <X className="size-3.5" />
                                  </Button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                const { item } = row;
                return (
                  <div key={row.key} className="flex items-center gap-2.5 px-3.5 py-2.5">
                    {item.kind === "file" ? (
                      <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    ) : item.kind === "chat" ? (
                      <ChatItemIcon
                        scope={item.issueScope}
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    ) : (
                      <ArtifactMediaIcon
                        mediaKind={item.mediaKind}
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    )}

                    {item.kind === "file" && item.contentPath ? (
                      <a
                        href={item.contentPath}
                        target="_blank"
                        rel="noreferrer"
                        className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                        title={item.relativePath ?? item.title}
                      >
                        {item.title}
                      </a>
                    ) : item.kind === "chat" && item.issueId ? (
                      <Link
                        to={`/issues/${encodeURIComponent(item.issueIdentifier ?? item.issueId)}`}
                        className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                        title={item.title}
                      >
                        {item.title}
                      </Link>
                    ) : item.kind === "artifact" && item.href ? (
                      /^https?:\/\//i.test(item.href) ? (
                        <a
                          href={item.href}
                          target="_blank"
                          rel="noreferrer"
                          className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                          title={item.title}
                        >
                          {item.title}
                        </a>
                      ) : (
                        <Link
                          to={item.href}
                          className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                          title={item.title}
                        >
                          {item.title}
                        </Link>
                      )
                    ) : (
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                        {item.title}
                      </span>
                    )}

                    {canEdit && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy}
                        aria-label={`Remove ${item.title}`}
                        onClick={() => removeItemsMutation.mutate([item.id])}
                      >
                        <X className="size-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })}
              {contextQuery.hasNextPage && (
                <div className="p-2 text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={contextQuery.isFetchingNextPage}
                    className="w-full text-xs text-muted-foreground"
                    onClick={() => void contextQuery.fetchNextPage()}
                  >
                    {contextQuery.isFetchingNextPage ? "Loading more…" : "Show more"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {uploadError && (
        <p role="alert" className="text-xs text-destructive">
          {uploadError}
        </p>
      )}
      {syncLinksMutation.error && (
        <p role="alert" className="text-xs text-destructive">
          {describeError(syncLinksMutation.error).body}
        </p>
      )}
      {removeItemsMutation.error && (
        <p role="alert" className="text-xs text-destructive">
          {describeError(removeItemsMutation.error).body}
        </p>
      )}
      {removeFolderMutation.error && (
        <p role="alert" className="text-xs text-destructive">
          {describeError(removeFolderMutation.error).body}
        </p>
      )}

      {chatsDialogOpen && (
        <ProjectChatsPickerDialog
          open={chatsDialogOpen}
          onOpenChange={(open) => {
            setChatsDialogOpen(open);
            if (!open) setChatsPickerSnapshot(null);
          }}
          companyId={project.companyId}
          initialSelected={chatsPickerSnapshot?.initial ?? initialChats}
          onConfirm={(selected) => {
            const baselineItemIdByIssueId =
              chatsPickerSnapshot?.itemIdByIssueId ??
              new Map(
                items
                  .filter((item) => item.kind === "chat" && item.issueId)
                  .map((item) => [item.issueId!, item.id] as const),
              );
            const currentIssueIds = new Set(initialChats.map((c) => c.id));
            const currentItemIds = new Set(items.map((item) => item.id));
            const selectedIds = new Set(selected.map((c) => c.id));
            const newIds = selected
              .map((c) => c.id)
              .filter((id) => !baselineItemIdByIssueId.has(id) && !currentIssueIds.has(id));
            const removedItemIds = [...baselineItemIdByIssueId.entries()]
              .filter(([issueId, itemId]) => !selectedIds.has(issueId) && currentItemIds.has(itemId))
              .map(([, itemId]) => itemId);
            if (newIds.length > 0 || removedItemIds.length > 0) {
              syncLinksMutation.mutate({
                add: newIds.length > 0 ? { chatIssueIds: newIds } : null,
                removeItemIds: removedItemIds,
              });
            }
          }}
        />
      )}

      {artifactsDialogOpen && (
        <ProjectArtifactsPickerDialog
          open={artifactsDialogOpen}
          onOpenChange={(open) => {
            setArtifactsDialogOpen(open);
            if (!open) setArtifactsPickerSnapshot(null);
          }}
          companyId={project.companyId}
          initialSelected={artifactsPickerSnapshot?.initial ?? initialArtifacts}
          onConfirm={(selected) => {
            const baselineItemIdByKey =
              artifactsPickerSnapshot?.itemIdByKey ??
              new Map(
                items
                  .filter(
                    (item) =>
                      item.kind === "artifact" &&
                      item.artifactSource &&
                      item.artifactSourceId,
                  )
                  .map(
                    (item) =>
                      [`${item.artifactSource}:${item.artifactSourceId}`, item.id] as const,
                  ),
              );
            const currentKeys = new Set(initialArtifacts.map((a) => a.key));
            const currentItemIds = new Set(items.map((item) => item.id));
            const selectedKeys = new Set(selected.map((a) => a.key));
            const added = selected
              .filter((a) => !baselineItemIdByKey.has(a.key) && !currentKeys.has(a.key))
              .map(({ key: _key, ...rest }) => rest);
            const removedItemIds = [...baselineItemIdByKey.entries()]
              .filter(([key, itemId]) => !selectedKeys.has(key) && currentItemIds.has(itemId))
              .map(([, itemId]) => itemId);
            if (added.length > 0 || removedItemIds.length > 0) {
              syncLinksMutation.mutate({
                add: added.length > 0 ? { artifacts: added } : null,
                removeItemIds: removedItemIds,
              });
            }
          }}
        />
      )}
    </section>
  );
}
