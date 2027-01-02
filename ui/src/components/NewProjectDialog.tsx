import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Project,
  ProjectContextFileUploadInput,
  ProjectContextInput,
  ProjectIconName,
  ProjectRepository,
} from "@paperclipai/shared";
import {
  Cloud,
  File as FileIcon,
  Folder as FolderIcon,
  FolderUp,
  GitBranch,
  Info,
  Layers,
  Loader2,
  LockKeyhole,
  MessageCircle,
  Plus,
  Settings2,
  X,
} from "lucide-react";
import { ApiError } from "@/api/api-error";
import { describeError } from "@/api/errors";
import { projectsApi } from "@/api/projects";
import { useCompany } from "@/context/CompanyContext";
import { useDialog } from "@/context/DialogContext";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { seedCreatedProjectCache } from "@/lib/project-detail-query";
import { queryKeys } from "@/lib/queryKeys";
import { trackRecentProject } from "@/lib/recent-projects";
import { useNavigate } from "@/lib/router";
import { cn, projectUrl } from "@/lib/utils";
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
import { ProjectIconColorPicker } from "./ProjectIconColorPicker";
import {
  repositoryOptionsKey,
  useProjectRepositoryOptions,
  useRefreshProjectRepositoryOptions,
} from "./ProjectRepositoryInput";
import { QueryErrorState, useQueryView } from "./QueryView";
import { SearchableSelect } from "./SearchableSelect";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Textarea } from "./ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

interface DraftUploadEntry {
  id: string;
  kind: "file" | "folder";
  name: string;
  status: "uploading" | "ready" | "error";
  error?: string;
  files: ProjectContextFileUploadInput[];
}

const MAX_CONCURRENT_DRAFT_UPLOADS = 4;
const MAX_UPLOAD_RETRY_ATTEMPTS = 3;

function generateCreateIdempotencyKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `proj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns true only when the server definitively rejected project creation without committing.
 * Network errors, timeouts (408), rate limits (429), and 5xx errors are uncertain: the server
 * may have created the project, so retry must reuse the exact saved payload and idempotency key.
 */
function isConfirmedCreateRejection(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 408 &&
    err.status !== 429
  );
}

async function uploadDraftWithRetry(companyId: string, file: File, relativePath: string) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await projectsApi.uploadDraftContextFile(companyId, file, relativePath);
    } catch (err) {
      const retryable = err instanceof ApiError && (err.status === 429 || err.status === 503);
      if (!retryable || attempt >= MAX_UPLOAD_RETRY_ATTEMPTS) {
        throw err;
      }
      const delayMs = Math.min(
        err.retryAfterMs !== null && err.retryAfterMs > 0 ? err.retryAfterMs : 150 * attempt,
        2000,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export function NewProjectDialog() {
  const { newProjectOpen, closeNewProject } = useDialog();
  const { selectedCompanyId } = useCompany();
  const navigate = useNavigate();
  const activeCompanyIdRef = useRef(selectedCompanyId);
  activeCompanyIdRef.current = selectedCompanyId;
  return selectedCompanyId && newProjectOpen
    ? (
        <NewProjectForm
          key={selectedCompanyId}
          companyId={selectedCompanyId}
          onClose={closeNewProject}
          onCreated={(project) => {
            if (activeCompanyIdRef.current === selectedCompanyId) {
              navigate(projectUrl(project));
            }
          }}
        />
      )
    : null;
}

/** `onCreated` runs with the new project before the form closes (a caller filing it somewhere, say). */
export function NewProjectForm({
  companyId,
  onClose,
  onCreated,
}: {
  companyId: string;
  onClose: () => void;
  onCreated?: (project: Project) => Promise<unknown> | void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<ProjectIconName | null>(null);
  const [color, setColor] = useState<string | null>(null);
  const [description, setDescription] = useState("");

  const [repos, setRepos] = useState<ProjectRepository[]>([]);
  const [defaultRepoId, setDefaultRepoId] = useState<string | null>(null);
  const [repoRefs, setRepoRefs] = useState<Record<string, string>>({});
  const [gitGrantId, setGitGrantId] = useState("");
  const [connecting, setConnecting] = useState(false);

  const [uploads, setUploads] = useState<DraftUploadEntry[]>([]);
  const [selectedChats, setSelectedChats] = useState<SelectedChatContext[]>([]);
  const [selectedArtifacts, setSelectedArtifacts] = useState<SelectedArtifactContext[]>([]);
  const [draggingFiles, setDraggingFiles] = useState(false);

  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [repoPopoverOpen, setRepoPopoverOpen] = useState(false);
  const [chatsDialogOpen, setChatsDialogOpen] = useState(false);
  const [artifactsDialogOpen, setArtifactsDialogOpen] = useState(false);
  const [openRepoConfigId, setOpenRepoConfigId] = useState<string | null>(null);
  const [pendingProgress, setPendingProgress] = useState<{
    attachedAssetIds: ReadonlySet<string>;
    attachedChatIds: ReadonlySet<string>;
    attachedArtifactKeys: ReadonlySet<string>;
    uncertainAssetIds: ReadonlySet<string>;
    uncertainChatIds: ReadonlySet<string>;
    uncertainArtifactKeys: ReadonlySet<string>;
  } | null>(null);
  const [hasUncertainCreate, setHasUncertainCreate] = useState(false);
  const hasPendingCreated = pendingProgress !== null;
  const suppressMenuCloseFocusRef = useRef(false);
  const createIdempotencyKeyRef = useRef<string>(generateCreateIdempotencyKey());
  const pendingCreateSubmissionRef = useRef<{
    payload: Parameters<typeof projectsApi.create>[1];
    initialFiles: ProjectContextFileUploadInput[];
    initialChats: string[];
    initialArtifacts: Array<{
      source: "document" | "attachment" | "work_product";
      sourceId: string;
      title?: string;
      mediaKind?: string | null;
      href?: string | null;
    }>;
  } | null>(null);
  const pendingCreatedRef = useRef<{
    project: Project;
    attachedAssetIds: Set<string>;
    attachedChatIds: Set<string>;
    attachedArtifactKeys: Set<string>;
    uncertainAssetIds: Set<string>;
    uncertainChatIds: Set<string>;
    uncertainArtifactKeys: Set<string>;
  } | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute("webkitdirectory", "");
      folderInputRef.current.setAttribute("directory", "");
    }
  }, []);

  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<string | null>(null);
  const environments = useQuery({
    queryKey: queryKeys.projects.environments(companyId),
    queryFn: () => projectsApi.environmentOptions(companyId),
    gcTime: 0,
  });
  const environmentView = useQueryView(environments);
  const options = environmentView.data;
  const groupOf = (id: string | null | undefined) =>
    options?.groups.find((group) => group.environments.some((environment) => environment.id === id));
  const onlyGroupRemains =
    options?.groups.length === 1 && Boolean(selectedEnvironmentId) && !groupOf(selectedEnvironmentId);
  const environmentId = onlyGroupRemains
    ? options?.defaultEnvironmentId
    : selectedEnvironmentId ?? options?.defaultEnvironmentId;
  const selectedGroup = groupOf(environmentId);
  const environmentReady = Boolean(
    environmentView.kind !== "error" &&
      options &&
      (!options.error || selectedGroup) &&
      (!options.groups.length || selectedGroup),
  );

  const environmentSelectGroups = useMemo(() => {
    if (!options?.groups.length) return [];
    return [
      {
        id: "environments",
        label: "Available environments",
        options: options.groups.map((group) => {
          const primaryId = group.environments[0]!.id;
          const label = group.environments.map((env) => env.name).join(", ");
          return {
            key: primaryId,
            value: primaryId,
            label,
            searchText: label,
          };
        }),
      },
    ];
  }, [options?.groups]);

  const repoQuery = useProjectRepositoryOptions(companyId);
  const repoRefresh = useRefreshProjectRepositoryOptions(companyId);
  const repoView = useQueryView(repoQuery);
  const availableRepos = useMemo(() => repoView.data?.repositories ?? [], [repoView.data?.repositories]);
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
    ...companyProjectsQuery(companyId),
    enabled: Boolean(companyId),
  });

  const availableReposById = useMemo(
    () => new Map(availableRepos.map((repo) => [repo.id, repo])),
    [availableRepos],
  );
  const recentProjectRepoIds = useMemo(() => {
    const projects = existingProjectsQuery.data ?? [];
    if (projects.length === 0) return [];
    const sortedProjects = projects
      .map((project) => ({
        project,
        updatedAtMs: new Date(project.updatedAt).getTime(),
      }))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const { project } of sortedProjects) {
      for (const workspace of project.workspaces ?? []) {
        const ghId = workspace.metadata?.githubRepositoryId;
        if (typeof ghId !== "string" || seen.has(ghId)) continue;
        seen.add(ghId);
        ordered.push(ghId);
      }
    }
    return ordered;
  }, [existingProjectsQuery.data]);

  const selectedRepoIds = useMemo(() => new Set(repos.map((repo) => repo.id)), [repos]);
  const suggestedRepos = useMemo(() => {
    if (repoState !== "ready" || availableRepos.length === 0 || repos.length > 0) return [];
    const recentOrder: ProjectRepository[] = [];
    const seen = new Set<string>();

    for (const ghId of recentProjectRepoIds) {
      if (recentOrder.length >= 3) break;
      if (seen.has(ghId) || selectedRepoIds.has(ghId)) continue;
      const matched = availableReposById.get(ghId);
      if (matched) {
        seen.add(ghId);
        recentOrder.push(matched);
      }
    }
    for (const repo of availableRepos) {
      if (recentOrder.length >= 3) break;
      if (seen.has(repo.id) || selectedRepoIds.has(repo.id)) continue;
      seen.add(repo.id);
      recentOrder.push(repo);
    }
    return recentOrder;
  }, [availableRepos, availableReposById, recentProjectRepoIds, repoState, repos.length, selectedRepoIds]);

  const effectiveDefaultRepoId = useMemo(() => {
    if (repos.length < 2) return null;
    if (defaultRepoId && repos.some((repo) => repo.id === defaultRepoId)) return defaultRepoId;
    return repos[0]?.id ?? null;
  }, [defaultRepoId, repos]);

  const privateRepoIds = useMemo(
    () => repos.filter((repo) => repo.private).map((repo) => repo.id),
    [repos],
  );
  const needsGitConsent = selectedGroup?.requiresGitAuthorization === true && privateRepoIds.length > 0;
  const uploadingCount = uploads.filter((entry) => entry.status === "uploading").length;
  const hasUploadError = uploads.some((entry) => entry.status === "error");
  const ready =
    environmentReady &&
    (!needsGitConsent || Boolean(gitGrantId)) &&
    uploadingCount === 0 &&
    !hasUploadError;

  const hasContextItems =
    repos.length > 0 ||
    uploads.length > 0 ||
    selectedChats.length > 0 ||
    selectedArtifacts.length > 0;

  function addRepository(repo: ProjectRepository) {
    setRepos((prev) => {
      if (prev.some((item) => item.id === repo.id)) return prev;
      const next = [...prev, repo];
      if (next.length === 1) setDefaultRepoId(repo.id);
      return next;
    });
    setGitGrantId("");
  }

  function removeRepository(repoId: string) {
    setRepos((prev) => prev.filter((item) => item.id !== repoId));
    setRepoRefs((prev) => {
      if (!(repoId in prev)) return prev;
      const next = { ...prev };
      delete next[repoId];
      return next;
    });
    if (defaultRepoId === repoId) setDefaultRepoId(null);
    setGitGrantId("");
  }

  function toggleRepository(repo: ProjectRepository) {
    if (selectedRepoIds.has(repo.id)) {
      removeRepository(repo.id);
    } else {
      addRepository(repo);
    }
  }

  async function uploadSingleFiles(files: File[]) {
    if (!files.length) return;
    const batchStamp = Date.now();
    const queued = files.map((file, index) => ({
      file,
      entryId: `file-${batchStamp}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    }));
    setUploads((prev) => [
      ...prev,
      ...queued.map(({ entryId, file }) => ({
        id: entryId,
        kind: "file" as const,
        name: file.name,
        status: "uploading" as const,
        files: [],
      })),
    ]);

    let nextIndex = 0;
    const workerCount = Math.min(MAX_CONCURRENT_DRAFT_UPLOADS, queued.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < queued.length) {
          const current = queued[nextIndex]!;
          nextIndex += 1;
          try {
            const uploaded = await uploadDraftWithRetry(
              companyId,
              current.file,
              current.file.name,
            );
            setUploads((prev) =>
              prev.map((entry) =>
                entry.id === current.entryId
                  ? {
                      ...entry,
                      status: "ready",
                      files: [
                        {
                          assetId: uploaded.assetId,
                          relativePath: current.file.name,
                          title: uploaded.originalFilename ?? current.file.name,
                        },
                      ],
                    }
                  : entry,
              ),
            );
          } catch (err) {
            setUploads((prev) =>
              prev.map((entry) =>
                entry.id === current.entryId
                  ? { ...entry, status: "error", error: describeError(err).body }
                  : entry,
              ),
            );
          }
        }
      }),
    );
  }

  async function uploadFolderFiles(files: File[]) {
    if (!files.length) return;
    const firstPath =
      (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || files[0]!.name;
    const folderName = firstPath.includes("/") ? `${firstPath.split("/")[0]}/` : `${firstPath}/`;
    const entryId = `folder-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setUploads((prev) => [
      ...prev,
      { id: entryId, kind: "folder", name: folderName, status: "uploading", files: [] },
    ]);
    try {
      const uploadedFiles: ProjectContextFileUploadInput[] = [];
      for (const file of files) {
        const rel =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const uploaded = await uploadDraftWithRetry(companyId, file, rel);
        uploadedFiles.push({
          assetId: uploaded.assetId,
          relativePath: rel,
          title: uploaded.originalFilename ?? file.name,
        });
      }
      setUploads((prev) =>
        prev.map((entry) =>
          entry.id === entryId ? { ...entry, status: "ready", files: uploadedFiles } : entry,
        ),
      );
    } catch (err) {
      setUploads((prev) =>
        prev.map((entry) =>
          entry.id === entryId
            ? { ...entry, status: "error", error: describeError(err).body }
            : entry,
        ),
      );
    }
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void uploadSingleFiles(files);
  }

  function handleFolderInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void uploadFolderFiles(files);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDraggingFiles(false);
    if (create.isPending || hasPendingCreated || hasUncertainCreate) return;
    const files = Array.from(event.dataTransfer.files ?? []);
    if (!files.length) return;
    void uploadSingleFiles(files);
  }

  const MAX_CONTEXT_FILES_PER_BATCH = 200;
  const MAX_CONTEXT_LINKS_PER_BATCH = 100;

  const create = useMutation({
    mutationFn: async () => {
      const fileUploads = uploads
        .filter((entry) => entry.status === "ready")
        .flatMap((entry) => entry.files);
      const chatIssueIds = selectedChats.map((chat) => chat.id);
      const artifacts = selectedArtifacts.map(({ key: _key, ...rest }) => rest);

      const syncPendingProgress = (state: NonNullable<typeof pendingCreatedRef.current>) => {
        setPendingProgress({
          attachedAssetIds: new Set(state.attachedAssetIds),
          attachedChatIds: new Set(state.attachedChatIds),
          attachedArtifactKeys: new Set(state.attachedArtifactKeys),
          uncertainAssetIds: new Set(state.uncertainAssetIds),
          uncertainChatIds: new Set(state.uncertainChatIds),
          uncertainArtifactKeys: new Set(state.uncertainArtifactKeys),
        });
      };

      let pending = pendingCreatedRef.current;
      if (!pending) {
        let submission = pendingCreateSubmissionRef.current;
        if (!submission) {
          const initialFiles = fileUploads.slice(0, MAX_CONTEXT_FILES_PER_BATCH);
          const initialChats = chatIssueIds.slice(0, MAX_CONTEXT_LINKS_PER_BATCH);
          const initialArtifacts = artifacts.slice(0, MAX_CONTEXT_LINKS_PER_BATCH);

          const hasInitialContext =
            initialFiles.length > 0 || initialChats.length > 0 || initialArtifacts.length > 0;
          const context: ProjectContextInput | undefined = hasInitialContext
            ? {
                ...(initialFiles.length > 0 ? { fileUploads: initialFiles } : {}),
                ...(initialChats.length > 0 ? { chatIssueIds: initialChats } : {}),
                ...(initialArtifacts.length > 0 ? { artifacts: initialArtifacts } : {}),
              }
            : undefined;

          const trimmedRefs: Record<string, string> = {};
          for (const repo of repos) {
            const ref = repoRefs[repo.id]?.trim();
            if (ref) trimmedRefs[repo.id] = ref;
          }

          submission = {
            payload: {
              idempotencyKey: createIdempotencyKeyRef.current,
              name: name.trim(),
              ...(description.trim() ? { description: description.trim() } : {}),
              ...(icon ? { icon } : {}),
              ...(color ? { color } : {}),
              status: "planned",
              repositoryIds: repos.map((repo) => repo.id),
              ...(effectiveDefaultRepoId ? { defaultRepositoryId: effectiveDefaultRepoId } : {}),
              ...(Object.keys(trimmedRefs).length > 0 ? { repositoryRefs: trimmedRefs } : {}),
              ...(needsGitConsent ? { gitAuthorizationGrantId: gitGrantId } : {}),
              ...(selectedGroup
                ? {
                    environmentId,
                    expectedStorageProviderPluginId: selectedGroup.storageProviderPluginId,
                  }
                : {}),
              ...(context ? { context } : {}),
            },
            initialFiles,
            initialChats,
            initialArtifacts,
          };
          pendingCreateSubmissionRef.current = submission;
          setHasUncertainCreate(true);
        }

        let created: Project;
        try {
          created = await projectsApi.create(companyId, submission.payload);
        } catch (err) {
          if (isConfirmedCreateRejection(err)) {
            pendingCreateSubmissionRef.current = null;
            setHasUncertainCreate(false);
            createIdempotencyKeyRef.current = generateCreateIdempotencyKey();
          }
          throw err;
        }

        pendingCreateSubmissionRef.current = null;
        setHasUncertainCreate(false);
        pending = {
          project: created,
          attachedAssetIds: new Set(submission.initialFiles.map((file) => file.assetId)),
          attachedChatIds: new Set(submission.initialChats),
          attachedArtifactKeys: new Set(
            submission.initialArtifacts.map((artifact) => `${artifact.source}:${artifact.sourceId}`),
          ),
          uncertainAssetIds: new Set(),
          uncertainChatIds: new Set(),
          uncertainArtifactKeys: new Set(),
        };
        pendingCreatedRef.current = pending;
        syncPendingProgress(pending);
        void client.invalidateQueries({ queryKey: queryKeys.projects.all(companyId) });
      }

      if (
        pending.uncertainAssetIds.size > 0 ||
        pending.uncertainChatIds.size > 0 ||
        pending.uncertainArtifactKeys.size > 0
      ) {
        let offset = 0;
        let reconciledAllPages = false;
        const maxReconcilePages = 100;
        for (let pageIndex = 0; pageIndex < maxReconcilePages; pageIndex += 1) {
          const page = await projectsApi.listContextPage(
            pending.project.id,
            { limit: 200, offset },
            companyId,
          );
          for (const item of page.items) {
            if (item.kind === "file" && item.assetId) {
              pending.attachedAssetIds.add(item.assetId);
              pending.uncertainAssetIds.delete(item.assetId);
            } else if (item.kind === "chat" && item.issueId) {
              pending.attachedChatIds.add(item.issueId);
              pending.uncertainChatIds.delete(item.issueId);
            } else if (item.kind === "artifact" && item.artifactSource && item.artifactSourceId) {
              const key = `${item.artifactSource}:${item.artifactSourceId}`;
              pending.attachedArtifactKeys.add(key);
              pending.uncertainArtifactKeys.delete(key);
            }
          }
          if (!page.hasMore || page.nextOffset === null) {
            reconciledAllPages = true;
            break;
          }
          offset = page.nextOffset;
        }
        if (!reconciledAllPages) {
          syncPendingProgress(pending);
          throw new Error("Could not verify saved project context; please retry.");
        }
        pending.uncertainAssetIds.clear();
        pending.uncertainChatIds.clear();
        pending.uncertainArtifactKeys.clear();
        syncPendingProgress(pending);
      }

      const remainingFiles = fileUploads.filter(
        (file) => !pending!.attachedAssetIds.has(file.assetId),
      );
      for (let i = 0; i < remainingFiles.length; i += MAX_CONTEXT_FILES_PER_BATCH) {
        const batch = remainingFiles.slice(i, i + MAX_CONTEXT_FILES_PER_BATCH);
        try {
          await projectsApi.addContextLinks(
            pending.project.id,
            { fileUploads: batch },
            companyId,
          );
        } catch (err) {
          if (!isConfirmedCreateRejection(err)) {
            for (const file of batch) pending.uncertainAssetIds.add(file.assetId);
            syncPendingProgress(pending);
          }
          throw err;
        }
        for (const file of batch) {
          pending.uncertainAssetIds.delete(file.assetId);
          pending.attachedAssetIds.add(file.assetId);
        }
        syncPendingProgress(pending);
      }

      const remainingChats = chatIssueIds.filter((chatId) => !pending!.attachedChatIds.has(chatId));
      for (let i = 0; i < remainingChats.length; i += MAX_CONTEXT_LINKS_PER_BATCH) {
        const batch = remainingChats.slice(i, i + MAX_CONTEXT_LINKS_PER_BATCH);
        try {
          await projectsApi.addContextLinks(
            pending.project.id,
            { chatIssueIds: batch },
            companyId,
          );
        } catch (err) {
          if (!isConfirmedCreateRejection(err)) {
            for (const chatId of batch) pending.uncertainChatIds.add(chatId);
            syncPendingProgress(pending);
          }
          throw err;
        }
        for (const chatId of batch) {
          pending.uncertainChatIds.delete(chatId);
          pending.attachedChatIds.add(chatId);
        }
        syncPendingProgress(pending);
      }

      const remainingArtifacts = artifacts.filter(
        (artifact) => !pending!.attachedArtifactKeys.has(`${artifact.source}:${artifact.sourceId}`),
      );
      for (let i = 0; i < remainingArtifacts.length; i += MAX_CONTEXT_LINKS_PER_BATCH) {
        const batch = remainingArtifacts.slice(i, i + MAX_CONTEXT_LINKS_PER_BATCH);
        try {
          await projectsApi.addContextLinks(
            pending.project.id,
            { artifacts: batch },
            companyId,
          );
        } catch (err) {
          if (!isConfirmedCreateRejection(err)) {
            for (const artifact of batch) {
              pending.uncertainArtifactKeys.add(`${artifact.source}:${artifact.sourceId}`);
            }
            syncPendingProgress(pending);
          }
          throw err;
        }
        for (const artifact of batch) {
          const key = `${artifact.source}:${artifact.sourceId}`;
          pending.uncertainArtifactKeys.delete(key);
          pending.attachedArtifactKeys.add(key);
        }
        syncPendingProgress(pending);
      }

      const completedProject = pending.project;
      pendingCreatedRef.current = null;
      setPendingProgress(null);
      return completedProject;
    },
    onSuccess: async (project) => {
      trackRecentProject(project.id, companyId);
      seedCreatedProjectCache(client, companyId, project);
      void client.invalidateQueries({ queryKey: queryKeys.projects.all(companyId) });
      if (selectedChats.length > 0) {
        void client.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
      }
      await onCreated?.(project);
      onClose();
    },
  });

  const formLocked = create.isPending || hasPendingCreated || hasUncertainCreate;
  const canSubmit =
    !create.isPending &&
    (hasUncertainCreate ||
      (hasPendingCreated
        ? uploadingCount === 0 && !hasUploadError
        : Boolean(name.trim()) && ready));

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="sr-only"
        aria-label="Upload files"
        onChange={handleFileInputChange}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="sr-only"
        aria-label="Upload folder"
        onChange={handleFolderInputChange}
      />

      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !create.isPending) onClose();
        }}
      >
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 shadow-sm sm:max-w-lg"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
        >
          {connecting ? (
            <div className="min-h-0 overflow-y-auto p-5">
              <DialogTitle className="sr-only">Connect GitHub</DialogTitle>
              <ConnectionSetupFlow
                host="dialog"
                serviceSlug="github"
                forceNewConnection
                onCancel={() => setConnecting(false)}
                onComplete={() => {
                  void client.invalidateQueries({ queryKey: repositoryOptionsKey(companyId) });
                  void client.invalidateQueries({
                    queryKey: ["project-git-authorization-options", companyId],
                  });
                  setConnecting(false);
                }}
              />
            </div>
          ) : (
            <form
              className="flex min-h-0 flex-col overflow-hidden"
              onSubmit={(event) => {
                event.preventDefault();
                if (canSubmit) create.mutate();
              }}
            >
              {/* Dialog header */}
              <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-5">
                <DialogTitle className="text-lg font-semibold">New project</DialogTitle>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={create.isPending}
                  aria-label="Close new project"
                  onClick={onClose}
                >
                  <X className="size-4" />
                </Button>
              </div>

              {/* Scrollable form body */}
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-1">
                {/* 1. Name (with icon and color) */}
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="new-project-name" className="text-sm font-medium text-foreground">
                    Name
                  </label>
                  <div className="flex items-center gap-2.5 rounded-md border border-input bg-transparent px-2.5 transition-(--tp-color-box-shadow) focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
                    <ProjectIconColorPicker
                      icon={icon}
                      color={color}
                      onSelectIcon={setIcon}
                      onSelectColor={setColor}
                      disabled={formLocked}
                    />
                    <input
                      ref={inputRef}
                      id="new-project-name"
                      aria-label="Project name"
                      type="text"
                      value={name}
                      disabled={formLocked}
                      onChange={(event) => setName(event.target.value)}
                      placeholder="Project name"
                      required
                      className="h-10 w-full min-w-0 border-0 bg-transparent text-base outline-none placeholder:text-muted-foreground md:text-sm"
                    />
                  </div>
                </div>

                {/* 2. What do you want to work on? (optional) */}
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="new-project-description"
                    className="flex items-baseline gap-1.5 text-sm font-medium text-foreground"
                  >
                    <span>What do you want to work on?</span>
                    <span className="text-xs font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <Textarea
                    id="new-project-description"
                    value={description}
                    disabled={formLocked}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="Describe goals, key decisions, or background for this project"
                    rows={3}
                    className="min-h-20 resize-y"
                  />
                </div>

                {/* 3. Context (optional) */}
                <section
                  aria-label="Project context"
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (!formLocked) setDraggingFiles(true);
                  }}
                  onDragLeave={() => setDraggingFiles(false)}
                  onDrop={handleDrop}
                  className={cn(
                    "flex flex-col rounded-lg border border-border bg-card/50 transition-colors",
                    draggingFiles && "border-ring bg-selected/40",
                  )}
                >
                  {/* Context header + add menu */}
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-sm font-medium text-foreground">Context</span>
                      <span className="text-xs text-muted-foreground">(optional)</span>
                    </div>

                    <DropdownMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={formLocked}
                          aria-label="Add context"
                          title="Add context"
                        >
                          <Plus className="size-4" />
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
                        <DropdownMenuItem
                          onSelect={() => {
                            suppressMenuCloseFocusRef.current = true;
                            setContextMenuOpen(false);
                            setRepoPopoverOpen(true);
                          }}
                        >
                          <GitBranch className="size-4" />
                          Add repository
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            suppressMenuCloseFocusRef.current = true;
                            setContextMenuOpen(false);
                            setChatsDialogOpen(true);
                          }}
                        >
                          <MessageCircle className="size-4" />
                          Add chats
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            setContextMenuOpen(false);
                            fileInputRef.current?.click();
                          }}
                        >
                          <FileIcon className="size-4" />
                          Upload files
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            setContextMenuOpen(false);
                            folderInputRef.current?.click();
                          }}
                        >
                          <FolderUp className="size-4" />
                          Upload folder
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            suppressMenuCloseFocusRef.current = true;
                            setContextMenuOpen(false);
                            setArtifactsDialogOpen(true);
                          }}
                        >
                          <Layers className="size-4" />
                          Add artifact
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>

                  {/* Environment row inside Context */}
                  {(environmentView.kind === "loading" ||
                    environmentView.kind === "reconnecting" ||
                    environmentView.kind === "error" ||
                    Boolean(options?.groups.length) ||
                    Boolean(options?.error)) && (
                    <div className="flex flex-col gap-2 border-t border-border/70 px-3.5 py-2.5">
                      {(environmentView.kind === "loading" ||
                        environmentView.kind === "reconnecting") && (
                        <p role="status" className="text-xs text-muted-foreground">
                          Loading environments…
                        </p>
                      )}
                      {environmentView.kind === "error" && (
                        <QueryErrorState
                          error={environmentView.error}
                          size="inline"
                          action="load project environments"
                          onRetry={environmentView.retry}
                          retrying={environmentView.isFetching}
                        />
                      )}
                      {options?.error && !selectedGroup && (
                        <p role="alert" className="text-xs text-destructive">
                          {options.error}
                        </p>
                      )}
                      {options && options.groups.length > 0 && (
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <Cloud className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate text-sm text-foreground">Environment</span>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <button
                                  type="button"
                                  aria-label="About project environments"
                                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  <Info className="size-3.5" />
                                </button>
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-64">
                                These environments can share this project&apos;s working files. The storage choice stays with the project.
                              </TooltipContent>
                            </Tooltip>
                          </div>

                          <div className="w-44 shrink-0">
                            <SearchableSelect
                              value={selectedGroup?.environments[0]?.id ?? ""}
                              groups={environmentSelectGroups}
                              disabled={formLocked || options.groups.length <= 1}
                              onValueChange={(next) => {
                                setSelectedEnvironmentId(next);
                                setGitGrantId("");
                              }}
                              placeholder="Select environment"
                              searchPlaceholder="Search environments…"
                              triggerAriaLabel="Project environment"
                              align="end"
                              contentWidth="auto"
                              triggerClassName="h-8 text-xs"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Repository search popover anchored under Context */}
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
                          setConnecting(true);
                        }}
                        onRefresh={repoRefresh.refresh}
                        refreshing={repoView.isFetching || repoRefresh.isRefreshing}
                        onRetry={() => {
                          void repoView.retry();
                        }}
                        onDone={() => setRepoPopoverOpen(false)}
                        closeOnSelect
                      />
                    </PopoverContent>
                  </Popover>

                  {/* Added Context items (crisp single-line rows, no badges or subtext) */}
                  {hasContextItems && (
                    <div className="divide-y divide-border/70 border-t border-border/70">
                      {repos.length > 0 && (
                        <div>
                          <div className="divide-y divide-border/70">
                            {repos.map((repo) => {
                              const isDefault = effectiveDefaultRepoId === repo.id;
                              return (
                                <div
                                  key={repo.id}
                                  className="flex items-center gap-2.5 px-3.5 py-2.5"
                                >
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

                                  <Popover
                                    open={openRepoConfigId === repo.id}
                                    onOpenChange={(next) => setOpenRepoConfigId(next ? repo.id : null)}
                                  >
                                    <PopoverTrigger asChild>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        disabled={formLocked}
                                        aria-label={`Configure ${repo.fullName}`}
                                        title="Configure repository"
                                      >
                                        <Settings2 className="size-3.5" />
                                      </Button>
                                    </PopoverTrigger>
                                    <PopoverContent align="end" className="w-72 p-3.5">
                                      <ProjectRepoConfigFields
                                        repo={repo}
                                        baseRef={repoRefs[repo.id] ?? ""}
                                        isDefault={isDefault}
                                        canSetDefault={repos.length > 1}
                                        onChangeBaseRef={(branch) =>
                                          setRepoRefs((prev) => ({ ...prev, [repo.id]: branch }))
                                        }
                                        onSetDefault={() => setDefaultRepoId(repo.id)}
                                      />
                                    </PopoverContent>
                                  </Popover>

                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    disabled={formLocked}
                                    aria-label={`Remove ${repo.fullName}`}
                                    onClick={() => removeRepository(repo.id)}
                                  >
                                    <X className="size-3.5" />
                                  </Button>
                                </div>
                              );
                            })}
                          </div>

                          {needsGitConsent && (
                            <div className="pb-3 pl-10 pr-3.5 pt-0.5">
                              <ProjectGitConnectionChoice
                                companyId={companyId}
                                value={gitGrantId}
                                onChange={setGitGrantId}
                                onConnect={() => setConnecting(true)}
                                repositoryIds={privateRepoIds}
                                disabled={formLocked}
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {/* Uploaded files & folders */}
                      {uploads.map((item) => {
                        const lockedFiles = pendingProgress
                          ? item.files.filter(
                              (file) =>
                                pendingProgress.attachedAssetIds.has(file.assetId) ||
                                pendingProgress.uncertainAssetIds.has(file.assetId),
                            )
                          : [];
                        const unattachedCount = item.files.length - lockedFiles.length;
                        const alreadyLocked =
                          pendingProgress !== null &&
                          item.files.length > 0 &&
                          unattachedCount === 0;
                        const partiallyLocked =
                          pendingProgress !== null &&
                          lockedFiles.length > 0 &&
                          unattachedCount > 0;
                        return (
                          <div key={item.id} className="flex flex-col gap-1 px-3.5 py-2.5">
                            <div className="flex items-center gap-2.5">
                              {item.status === "uploading" ? (
                                <Loader2
                                  className="size-4 shrink-0 animate-spin text-muted-foreground"
                                  aria-label={`Uploading ${item.name}`}
                                />
                              ) : item.kind === "folder" ? (
                                <FolderIcon
                                  className="size-4 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                              ) : (
                                <FileIcon
                                  className="size-4 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                              )}
                              <span
                                className={cn(
                                  "min-w-0 flex-1 truncate text-sm font-medium",
                                  item.status === "error" ? "text-destructive" : "text-foreground",
                                )}
                                title={item.name}
                              >
                                {item.name}
                              </span>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={create.isPending || hasUncertainCreate || alreadyLocked}
                                aria-label={
                                  partiallyLocked
                                    ? `Skip ${unattachedCount} unsaved files in ${item.name}`
                                    : `Remove ${item.name}`
                                }
                                title={
                                  partiallyLocked
                                    ? `Keep ${lockedFiles.length} saved files and skip ${unattachedCount} unsaved files`
                                    : undefined
                                }
                                onClick={() =>
                                  setUploads((prev) =>
                                    partiallyLocked
                                      ? prev.map((entry) =>
                                          entry.id === item.id
                                            ? { ...entry, files: lockedFiles }
                                            : entry,
                                        )
                                      : prev.filter((entry) => entry.id !== item.id),
                                  )
                                }
                              >
                                <X className="size-3.5" />
                              </Button>
                            </div>
                            {item.status === "error" && item.error && (
                              <p role="alert" className="pl-6.5 text-xs text-destructive">
                                {item.error}
                              </p>
                            )}
                          </div>
                        );
                      })}

                      {/* Linked chats & tasks */}
                      {selectedChats.map((chat) => {
                        const alreadyLocked = Boolean(
                          pendingProgress?.attachedChatIds.has(chat.id) ||
                            pendingProgress?.uncertainChatIds.has(chat.id),
                        );
                        return (
                          <div key={chat.id} className="flex items-center gap-2.5 px-3.5 py-2.5">
                            <ChatItemIcon
                              scope={chat.scope}
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                            <span
                              className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                              title={chat.title}
                            >
                              {chat.title}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={create.isPending || hasUncertainCreate || alreadyLocked}
                              aria-label={`Remove ${chat.title}`}
                              onClick={() =>
                                setSelectedChats((prev) => prev.filter((c) => c.id !== chat.id))
                              }
                            >
                              <X className="size-3.5" />
                            </Button>
                          </div>
                        );
                      })}

                      {/* Linked artifacts */}
                      {selectedArtifacts.map((artifact) => {
                        const alreadyLocked = Boolean(
                          pendingProgress?.attachedArtifactKeys.has(artifact.key) ||
                            pendingProgress?.uncertainArtifactKeys.has(artifact.key),
                        );
                        return (
                          <div key={artifact.key} className="flex items-center gap-2.5 px-3.5 py-2.5">
                            <ArtifactMediaIcon
                              mediaKind={artifact.mediaKind}
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                            <span
                              className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                              title={artifact.title}
                            >
                              {artifact.title}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={create.isPending || hasUncertainCreate || alreadyLocked}
                              aria-label={`Remove ${artifact.title}`}
                              onClick={() =>
                                setSelectedArtifacts((prev) =>
                                  prev.filter((a) => a.key !== artifact.key),
                                )
                              }
                            >
                              <X className="size-3.5" />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Deterministic Suggested recent repositories */}
                  {repoState === "ready" && suggestedRepos.length > 0 && (
                    <div className="border-t border-border/70 px-3.5 pb-3 pt-2.5">
                      <p className="mb-1.5 text-xs font-medium text-muted-foreground">Suggested</p>
                      <div className="divide-y divide-border/60">
                        {suggestedRepos.map((repo) => (
                          <button
                            key={repo.id}
                            type="button"
                            disabled={formLocked}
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

                  {!repoPopoverOpen &&
                    repoState === "ready" &&
                    (repoView.data?.failedConnectionCount ?? 0) > 0 && (
                      <div
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-destructive/5 px-3.5 py-2 text-xs text-destructive"
                      >
                        <span>
                          Some GitHub connections could not load. Reconnect them in Apps or try again.
                        </span>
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

                  {repoState === "disconnected" && repos.length === 0 && (
                    <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2.5">
                      <span className="text-xs text-muted-foreground">
                        Connect GitHub to add repositories to this project.
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={formLocked}
                        onClick={() => setConnecting(true)}
                      >
                        Connect GitHub
                      </Button>
                    </div>
                  )}
                </section>
              </div>

              {hasPendingCreated && create.status === "error" && (
                <p role="status" className="px-5 pt-3 text-xs text-muted-foreground">
                  The project was created, but some context items could not be attached. Retry to finish attaching them.
                </p>
              )}
              {!hasPendingCreated && hasUncertainCreate && create.status === "error" && (
                <p role="status" className="px-5 pt-3 text-xs text-muted-foreground">
                  We couldn&apos;t confirm whether the project was created. Retry to recover it.
                </p>
              )}
              {create.status === "error" && (
                <p role="alert" className="px-5 pt-3 text-sm text-destructive">
                  {describeError(create.error).body}
                </p>
              )}

              {/* Paperclip canonical dialog footer: Cancel left, Primary right */}
              <div className="flex shrink-0 items-center justify-between gap-2 px-5 py-5">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={create.isPending}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={!canSubmit}
                >
                  {create.isPending
                    ? hasPendingCreated
                      ? "Attaching context…"
                      : "Creating…"
                    : uploadingCount > 0
                      ? "Uploading…"
                      : hasPendingCreated
                        ? "Retry remaining context"
                        : hasUncertainCreate
                          ? "Retry project creation"
                          : "Create project"}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {chatsDialogOpen && (
        <ProjectChatsPickerDialog
          open={chatsDialogOpen}
          onOpenChange={setChatsDialogOpen}
          companyId={companyId}
          initialSelected={selectedChats}
          onConfirm={setSelectedChats}
        />
      )}

      {artifactsDialogOpen && (
        <ProjectArtifactsPickerDialog
          open={artifactsDialogOpen}
          onOpenChange={setArtifactsDialogOpen}
          companyId={companyId}
          initialSelected={selectedArtifacts}
          onConfirm={setSelectedArtifacts}
        />
      )}
    </>
  );
}
