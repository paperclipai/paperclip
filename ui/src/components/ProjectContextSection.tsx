import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
} from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Project,
  ProjectContextInput,
  ProjectContextItem,
  ProjectRepository,
} from "@paperclipai/shared";
import {
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  Folder as FolderIcon,
  FolderUp,
  GitBranch,
  Layers,
  Loader2,
  LockKeyhole,
  MessageCircle,
  Plus,
  Settings2,
  X,
} from "lucide-react";
import { describeError } from "@/api/errors";
import { projectsApi } from "@/api/projects";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { LegacyProjectRepository } from "./LegacyProjectRepository";
import {
  ArtifactMediaIcon,
  ChatItemIcon,
  ProjectArtifactsPickerDialog,
  ProjectChatsPickerDialog,
  ProjectRepoConfigFields,
  ProjectRepositorySearchList,
  type RepoPickerState,
  type SelectedArtifactContext,
  type SelectedChatContext,
} from "./ProjectContextPickers";
import { ProjectGitConnectionChoice } from "./ProjectGitConnectionChoice";
import {
  repositoryOptionsKey,
  useProjectRepositoryOptions,
  useRefreshProjectRepositoryOptions,
} from "./ProjectRepositoryInput";
import { QueryErrorState, QueryPlaceholder, useQueryView } from "./QueryView";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./ui/popover";

const CONTEXT_PAGE_SIZE = 50;
const MAX_CONTEXT_FILES_PER_BATCH = 200;
const MAX_CONTEXT_LINKS_PER_BATCH = 100;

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
  includeRepositories = false,
  environmentRow,
}: {
  project: Project;
  canEdit?: boolean;
  includeRepositories?: boolean;
  environmentRow?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [menuOpen, setMenuOpen] = useState(false);
  const [repoPopoverOpen, setRepoPopoverOpen] = useState(false);
  const [openRepoConfigId, setOpenRepoConfigId] = useState<string | null>(null);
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
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const suppressMenuCloseFocusRef = useRef(false);

  // Repository draft state (active only when includeRepositories is enabled)
  const savedRepos = useMemo<ProjectRepository[]>(
    () =>
      includeRepositories
        ? (project.workspaces ?? []).flatMap((workspace) => {
            const id = workspace.metadata?.githubRepositoryId;
            return typeof id === "string" && workspace.repoUrl
              ? [
                  {
                    id,
                    fullName: workspace.name,
                    url: workspace.repoUrl,
                    private: workspace.metadata?.githubRepositoryPrivate === true,
                    connections: [],
                  },
                ]
              : [];
          })
        : [],
    [includeRepositories, project.workspaces],
  );
  const savedRepoRefs = useMemo<Record<string, string>>(() => {
    if (!includeRepositories) return {};
    const refs: Record<string, string> = {};
    for (const workspace of project.workspaces ?? []) {
      const id = workspace.metadata?.githubRepositoryId;
      if (typeof id === "string" && workspace.repoUrl) {
        const ref = (workspace.repoRef ?? workspace.defaultRef ?? "").trim();
        if (ref) refs[id] = ref;
      }
    }
    return refs;
  }, [includeRepositories, project.workspaces]);
  const legacyWorkspaces = useMemo(
    () =>
      includeRepositories
        ? (project.workspaces ?? []).filter(
            (workspace) => workspace.repoUrl && !workspace.metadata?.githubRepositoryId,
          )
        : [],
    [includeRepositories, project.workspaces],
  );
  const savedPrimaryWorkspace = includeRepositories
    ? (project.workspaces ?? []).find((workspace) => workspace.isPrimary)
    : undefined;
  const savedDefaultId = savedPrimaryWorkspace?.metadata?.githubRepositoryId;
  const hasNonGithubPrimaryWorkspace = Boolean(
    savedPrimaryWorkspace && typeof savedDefaultId !== "string",
  );

  const [repoDraft, setRepoDraft] = useState<ProjectRepository[] | null>(null);
  const [defaultRepoDraft, setDefaultRepoDraft] = useState<string | null>(null);
  const [repoRefsDraft, setRepoRefsDraft] = useState<Record<string, string> | null>(null);
  const [gitGrantId, setGitGrantId] = useState("");
  const [connectingGitHub, setConnectingGitHub] = useState(false);

  const currentRepos = repoDraft ?? savedRepos;
  const currentRepoRefs = repoRefsDraft ?? savedRepoRefs;
  const selectedRepoIds = useMemo(
    () => new Set(currentRepos.map((repo) => repo.id)),
    [currentRepos],
  );
  const pickedDefaultId =
    defaultRepoDraft && currentRepos.some((repo) => repo.id === defaultRepoDraft)
      ? defaultRepoDraft
      : undefined;
  const removedSavedDefault =
    typeof savedDefaultId === "string" &&
    savedRepos.some((repo) => repo.id === savedDefaultId) &&
    !currentRepos.some((repo) => repo.id === savedDefaultId);
  const chosenDefaultId = pickedDefaultId ?? (removedSavedDefault ? currentRepos[0]?.id : undefined);
  const effectiveDefaultRepoId =
    chosenDefaultId ??
    (typeof savedDefaultId === "string" && currentRepos.some((repo) => repo.id === savedDefaultId)
      ? savedDefaultId
      : !hasNonGithubPrimaryWorkspace && currentRepos.length > 1
        ? currentRepos[0]?.id
        : undefined);

  const repoRefsDirty = useMemo(() => {
    if (!repoRefsDraft) return false;
    return currentRepos.some(
      (repo) => (repoRefsDraft[repo.id]?.trim() ?? "") !== (savedRepoRefs[repo.id]?.trim() ?? ""),
    );
  }, [currentRepos, repoRefsDraft, savedRepoRefs]);

  const repoListChanged = useMemo(() => {
    if (repoDraft === null) return false;
    if (repoDraft.length !== savedRepos.length) return true;
    const savedIds = new Set(savedRepos.map((repo) => repo.id));
    return repoDraft.some((repo) => !savedIds.has(repo.id));
  }, [repoDraft, savedRepos]);

  const repoDirty =
    includeRepositories &&
    (repoListChanged ||
      (chosenDefaultId !== undefined && chosenDefaultId !== savedDefaultId) ||
      repoRefsDirty);

  const hasPrivateRepo = currentRepos.some((repo) => repo.private);
  const needsBackgroundAccess =
    includeRepositories &&
    hasPrivateRepo &&
    project.workspaceProvider?.requiresGitAuthorization === true;
  const authorizationQuery = useQuery({
    queryKey: ["project-git-authorization", project.companyId, project.id],
    queryFn: () => projectsApi.gitAuthorization(project.id),
    enabled: needsBackgroundAccess,
  });
  const authorizationView = useQueryView(authorizationQuery);
  const authorizationReady =
    authorizationView.data !== undefined && authorizationView.kind !== "error";
  const authorizedRepositoryIds = authorizationView.data?.authorizedRepositoryIds;
  const authorizedRepositories = useMemo(
    () => new Set(authorizedRepositoryIds),
    [authorizedRepositoryIds],
  );
  const savedGrantCoversRepositories =
    Boolean(authorizationView.data?.grantId) &&
    currentRepos.every((repo) => !repo.private || authorizedRepositories.has(repo.id));
  const needsGitConsent =
    needsBackgroundAccess && authorizationReady && !savedGrantCoversRepositories;

  const repoQuery = useProjectRepositoryOptions(project.companyId, {
    enabled: includeRepositories && canEdit && (repoPopoverOpen || currentRepos.length === 0),
  });
  const repoRefresh = useRefreshProjectRepositoryOptions(project.companyId);
  const repoView = useQueryView(repoQuery);
  const availableRepos = useMemo(
    () => repoView.data?.repositories ?? [],
    [repoView.data?.repositories],
  );
  const availableReposById = useMemo(
    () => new Map(availableRepos.map((repo) => [repo.id, repo])),
    [availableRepos],
  );
  const repoState: RepoPickerState =
    repoView.kind === "loading" || repoView.kind === "reconnecting"
      ? "loading"
      : repoView.kind === "error"
        ? "error"
        : !repoView.data?.connectionCount
          ? "disconnected"
          : repoView.data.failedConnectionCount && !availableRepos.length
            ? "error"
            : !availableRepos.length
              ? "empty"
              : "ready";

  const existingProjectsQuery = useQuery({
    ...companyProjectsQuery(project.companyId),
    enabled: includeRepositories && canEdit && currentRepos.length === 0 && Boolean(project.companyId),
  });
  const recentProjectRepoIds = useMemo(() => {
    const existingProjects = existingProjectsQuery.data ?? [];
    if (existingProjects.length === 0) return [];
    const sortedProjects = [...existingProjects].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const existingProject of sortedProjects) {
      for (const workspace of existingProject.workspaces ?? []) {
        const ghId = workspace.metadata?.githubRepositoryId;
        if (typeof ghId === "string" && !seen.has(ghId)) {
          seen.add(ghId);
          ordered.push(ghId);
        }
      }
    }
    return ordered;
  }, [existingProjectsQuery.data]);

  const suggestedRepos = useMemo(() => {
    if (!includeRepositories || repoState !== "ready" || currentRepos.length > 0) return [];
    const suggestions: ProjectRepository[] = [];
    const seen = new Set<string>();
    for (const ghId of recentProjectRepoIds) {
      if (suggestions.length >= 3) break;
      if (seen.has(ghId) || selectedRepoIds.has(ghId)) continue;
      const matched = availableReposById.get(ghId);
      if (matched) {
        seen.add(ghId);
        suggestions.push(matched);
      }
    }
    for (const repo of availableRepos) {
      if (suggestions.length >= 3) break;
      if (seen.has(repo.id) || selectedRepoIds.has(repo.id)) continue;
      seen.add(repo.id);
      suggestions.push(repo);
    }
    return suggestions;
  }, [
    availableRepos,
    availableReposById,
    currentRepos.length,
    includeRepositories,
    recentProjectRepoIds,
    repoState,
    selectedRepoIds,
  ]);

  const saveReposMutation = useMutation({
    mutationFn: () => {
      let refsPayload: Record<string, string> | undefined;
      if (repoRefsDirty || repoRefsDraft !== null) {
        refsPayload = {};
        for (const repo of currentRepos) {
          const nextRef = currentRepoRefs[repo.id]?.trim() ?? "";
          const prevRef = savedRepoRefs[repo.id]?.trim() ?? "";
          if (nextRef !== prevRef || (nextRef && !savedRepos.some((saved) => saved.id === repo.id))) {
            refsPayload[repo.id] = nextRef;
          }
        }
        if (Object.keys(refsPayload).length === 0) {
          refsPayload = undefined;
        }
      }
      return projectsApi.setRepositories(
        project.id,
        currentRepos.map((repo) => repo.id),
        needsGitConsent ? gitGrantId : undefined,
        chosenDefaultId,
        refsPayload,
      );
    },
    onSuccess: (updated) => {
      for (const ref of new Set([project.id, project.urlKey])) {
        queryClient.setQueriesData({ queryKey: queryKeys.projects.detail(ref) }, updated);
        void queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(ref) });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(project.companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(project.id) });
      void queryClient.invalidateQueries({
        queryKey: ["project-git-authorization", project.companyId, project.id],
      });
      setRepoDraft(null);
      setDefaultRepoDraft(null);
      setRepoRefsDraft(null);
      setGitGrantId("");
    },
  });

  function addRepository(repo: ProjectRepository) {
    setRepoDraft((prev) => {
      const base = prev ?? savedRepos;
      if (base.some((item) => item.id === repo.id)) return base;
      return [...base, repo];
    });
    setGitGrantId("");
    saveReposMutation.reset();
  }

  function removeRepository(repoId: string) {
    setRepoDraft((prev) => (prev ?? savedRepos).filter((item) => item.id !== repoId));
    setRepoRefsDraft((prev) => {
      if (!prev || !(repoId in prev)) return prev;
      const next = { ...prev };
      delete next[repoId];
      return next;
    });
    if (defaultRepoDraft === repoId) setDefaultRepoDraft(null);
    if (openRepoConfigId === repoId) setOpenRepoConfigId(null);
    setGitGrantId("");
    saveReposMutation.reset();
  }

  function toggleRepository(repo: ProjectRepository) {
    if (selectedRepoIds.has(repo.id)) {
      removeRepository(repo.id);
    } else {
      addRepository(repo);
    }
  }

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
  const contextRefreshOrPageError =
    hasLoadedContext && contextQuery.error ? contextQuery.error : null;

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

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDraggingFiles(false);
    if (!canEdit || uploading) return;
    const files = Array.from(event.dataTransfer.files ?? []);
    if (!files.length) return;
    void uploadFiles(files, false);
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
        .filter(
          (item) =>
            item.kind === "artifact" &&
            item.artifactSource &&
            item.artifactSourceId &&
            item.issueId,
        )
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
    removeFolderMutation.isPending ||
    saveReposMutation.isPending;

  const hasRepoRows = includeRepositories && (currentRepos.length > 0 || legacyWorkspaces.length > 0);
  const hasAnyItems = hasRepoRows || displayRows.length > 0;
  const showRepoFooter =
    includeRepositories &&
    (repoDirty || saveReposMutation.status === "error" || saveReposMutation.isSuccess);

  return (
    <section
      aria-label="Project context"
      className={cn("flex min-w-0 flex-col gap-3", !includeRepositories && "py-4")}
    >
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

      <div
        className={cn(
          "rounded-lg border bg-card/50 transition-colors",
          draggingFiles ? "border-primary/60 ring-2 ring-primary/15" : "border-border",
        )}
        onDragOver={(event) => {
          if (!canEdit || uploading) return;
          event.preventDefault();
          if (!draggingFiles) setDraggingFiles(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDraggingFiles(false);
          }
        }}
        onDrop={handleDrop}
      >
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
              <DropdownMenuContent
                align="end"
                className="w-52"
                onCloseAutoFocus={(event) => {
                  if (suppressMenuCloseFocusRef.current) {
                    suppressMenuCloseFocusRef.current = false;
                    event.preventDefault();
                  }
                }}
              >
                {includeRepositories && (
                  <DropdownMenuItem
                    onSelect={() => {
                      suppressMenuCloseFocusRef.current = true;
                      setMenuOpen(false);
                      setRepoPopoverOpen(true);
                    }}
                  >
                    <GitBranch className="size-4" />
                    Add repository
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onSelect={() => {
                    suppressMenuCloseFocusRef.current = true;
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
                    suppressMenuCloseFocusRef.current = true;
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

        {/* Optional Environment row inside Context */}
        {environmentRow}

        {/* Repository search popover anchored under Context */}
        {includeRepositories && canEdit && (
          <Popover open={repoPopoverOpen} onOpenChange={setRepoPopoverOpen}>
            <PopoverAnchor asChild>
              <div className="h-0 w-full" aria-hidden="true" />
            </PopoverAnchor>
            <PopoverContent
              align="center"
              side="bottom"
              sideOffset={4}
              className="w-(--radix-popover-trigger-width) min-w-72 p-0"
            >
              <ProjectRepositorySearchList
                available={availableRepos}
                selectedIds={selectedRepoIds}
                state={repoState}
                failedConnectionCount={repoView.data?.failedConnectionCount}
                onToggleRepo={toggleRepository}
                onConnectGitHub={() => {
                  setRepoPopoverOpen(false);
                  setConnectingGitHub(true);
                }}
                onRefresh={repoRefresh.refresh}
                refreshing={repoView.isFetching || repoRefresh.isRefreshing}
                onRetry={() => {
                  void repoView.retry();
                }}
                onDone={() => setRepoPopoverOpen(false)}
              />
            </PopoverContent>
          </Popover>
        )}

        {/* Unified Context items (repositories + legacy repos + files/folders + chats + artifacts) */}
        <div className="divide-y divide-border/70 border-t border-border/70">
          {includeRepositories && (currentRepos.length > 0 || legacyWorkspaces.length > 0) && (
            <div
              role="region"
              aria-label="Repositories"
              className="divide-y divide-border/70"
            >
              {currentRepos.map((repo) => {
                const isDefault = effectiveDefaultRepoId === repo.id;
                return (
                  <div key={repo.id} className="flex items-center gap-2.5 px-3.5 py-2.5">
                    <GitBranch
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span
                        className="truncate text-sm font-medium text-foreground"
                        title={repo.fullName}
                      >
                        {repo.fullName}
                      </span>
                      {repo.private && (
                        <LockKeyhole
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-label="Private repository"
                        />
                      )}
                    </div>

                    {canEdit && (
                      <>
                        <Popover
                          open={openRepoConfigId === repo.id}
                          onOpenChange={(next) => setOpenRepoConfigId(next ? repo.id : null)}
                        >
                          <PopoverTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={saveReposMutation.isPending}
                              aria-label={`Configure ${repo.fullName}`}
                              title="Configure repository"
                            >
                              <Settings2 className="size-3.5" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent align="end" className="w-72 p-3.5">
                            <ProjectRepoConfigFields
                              repo={repo}
                              baseRef={currentRepoRefs[repo.id] ?? ""}
                              isDefault={isDefault}
                              canSetDefault={
                                currentRepos.length > 1 || hasNonGithubPrimaryWorkspace
                              }
                              onChangeBaseRef={(branch) => {
                                setRepoRefsDraft((prev) => ({
                                  ...(prev ?? savedRepoRefs),
                                  [repo.id]: branch,
                                }));
                                saveReposMutation.reset();
                              }}
                              onSetDefault={() => {
                                setDefaultRepoDraft(repo.id);
                                saveReposMutation.reset();
                              }}
                            />
                          </PopoverContent>
                        </Popover>

                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={saveReposMutation.isPending}
                          aria-label={`Remove ${repo.fullName}`}
                          onClick={() => removeRepository(repo.id)}
                        >
                          <X className="size-3.5" />
                        </Button>
                      </>
                    )}
                  </div>
                );
              })}

              {legacyWorkspaces.map((workspace) => (
                <div key={workspace.id} className="px-3.5 py-2.5">
                  <LegacyProjectRepository workspace={workspace} projectRef={project.urlKey} />
                </div>
              ))}
            </div>
          )}

          {includeRepositories && repoDirty && needsBackgroundAccess && (
            <div className="px-3.5 py-3">
              {(authorizationView.kind === "loading" ||
                authorizationView.kind === "reconnecting") && (
                <QueryPlaceholder size="inline" label="Checking GitHub access" />
              )}
              {authorizationView.kind === "error" && (
                <QueryErrorState
                  size="inline"
                  error={authorizationView.error}
                  action="check GitHub access"
                  onRetry={authorizationView.retry}
                  retrying={authorizationView.isFetching}
                />
              )}
              {needsGitConsent && (
                <ProjectGitConnectionChoice
                  companyId={project.companyId}
                  value={gitGrantId}
                  onChange={setGitGrantId}
                  onConnect={() => setConnectingGitHub(true)}
                  repositoryIds={currentRepos.filter((repo) => repo.private).map((repo) => repo.id)}
                  disabled={saveReposMutation.isPending}
                />
              )}
            </div>
          )}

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
          ) : (
            <>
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
              {!hasAnyItems && !contextQuery.hasNextPage && !contextRefreshOrPageError && (
                <p className="px-3.5 py-3 text-xs text-muted-foreground">
                  {includeRepositories
                    ? "No repositories, files, chats, or artifacts added yet."
                    : "No files, chats, or artifacts attached yet."}
                </p>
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
                            <ChevronDown
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRight
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                          <FolderIcon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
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
                      <FileIcon
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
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
                    ) : item.kind === "artifact" && (item.href?.trim() || item.issueId) ? (
                      (() => {
                        const artifactHref =
                          item.href?.trim() ||
                          `/issues/${encodeURIComponent(item.issueIdentifier ?? item.issueId!)}`;
                        return /^https?:\/\//i.test(artifactHref) ? (
                          <a
                            href={artifactHref}
                            target="_blank"
                            rel="noreferrer"
                            className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                            title={item.title}
                          >
                            {item.title}
                          </a>
                        ) : (
                          <Link
                            to={artifactHref}
                            className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                            title={item.title}
                          >
                            {item.title}
                          </Link>
                        );
                      })()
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
            </>
          )}
        </div>

        {/* Deterministic Suggested recent repositories when project has no repositories yet */}
        {includeRepositories && canEdit && repoState === "ready" && suggestedRepos.length > 0 && (
          <div className="border-t border-border/70 px-3.5 pb-3 pt-2.5">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">Suggested</p>
            <div className="divide-y divide-border/60">
              {suggestedRepos.map((repo) => (
                <button
                  key={repo.id}
                  type="button"
                  disabled={saveReposMutation.isPending}
                  onClick={() => addRepository(repo)}
                  className="flex w-full cursor-pointer items-center gap-2.5 py-2 text-left text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                >
                  <Plus className="size-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
                  {repo.private && (
                    <LockKeyhole
                      className="size-3 shrink-0 opacity-70"
                      aria-label="Private repository"
                    />
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {includeRepositories &&
          canEdit &&
          !repoPopoverOpen &&
          repoState === "ready" &&
          (repoView.data?.failedConnectionCount ?? 0) > 0 && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-destructive/5 px-3.5 py-2 text-xs text-destructive"
            >
              <span>Some GitHub connections could not load. Reconnect them in Apps or try again.</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={repoView.isFetching}
                onClick={() => {
                  void repoView.retry();
                }}
              >
                Try again
              </Button>
            </div>
          )}

        {includeRepositories &&
          canEdit &&
          repoState === "disconnected" &&
          currentRepos.length === 0 && (
            <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2.5">
              <span className="text-xs text-muted-foreground">
                Connect GitHub to add repositories to this project.
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setConnectingGitHub(true)}
              >
                Connect GitHub
              </Button>
            </div>
          )}

        {showRepoFooter && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 bg-muted/20 px-3.5 py-2.5">
            {saveReposMutation.status === "error" && (
              <p role="alert" className="mr-auto text-xs text-destructive">
                {describeError(saveReposMutation.error).body}
              </p>
            )}
            {saveReposMutation.isSuccess && !repoDirty && (
              <span role="status" className="mr-auto text-xs text-muted-foreground">
                Changes saved
              </span>
            )}
            {repoDirty && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saveReposMutation.isPending}
                  onClick={() => {
                    setRepoDraft(null);
                    setDefaultRepoDraft(null);
                    setRepoRefsDraft(null);
                    setGitGrantId("");
                    saveReposMutation.reset();
                  }}
                >
                  Discard changes
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    saveReposMutation.isPending ||
                    (needsBackgroundAccess && !authorizationReady) ||
                    (needsGitConsent && !gitGrantId)
                  }
                  onClick={() => saveReposMutation.mutate()}
                >
                  {saveReposMutation.isPending ? "Saving…" : "Save changes"}
                </Button>
              </>
            )}
          </div>
        )}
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

      {includeRepositories && (
        <Dialog open={connectingGitHub} onOpenChange={setConnectingGitHub}>
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            className="max-h-(--sz-calc-18) overflow-y-auto sm:max-w-2xl"
          >
            <DialogTitle className="sr-only">Connect GitHub</DialogTitle>
            <ConnectionSetupFlow
              host="dialog"
              serviceSlug="github"
              forceNewConnection
              onCancel={() => setConnectingGitHub(false)}
              onComplete={() => {
                void queryClient.invalidateQueries({
                  queryKey: repositoryOptionsKey(project.companyId),
                });
                void queryClient.invalidateQueries({
                  queryKey: ["project-git-authorization-options", project.companyId],
                });
                setConnectingGitHub(false);
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
