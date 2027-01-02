import { uiStyle } from "@/lib/ui-refresh";
import { authApi } from "@/api/auth";
import { accessApi } from "@/api/access";
import { canManageProjectPrivacy } from "@/lib/issuePrivacy";
import { useWorkspaceIsolationControls } from "@/hooks/useWorkspaceIsolationControls";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project, SharedWorkspaceConcurrency } from "@paperclipai/shared";
import { ProjectGitAuthorization } from "./ProjectGitAuthorization";
import { ProjectContextSection } from "./ProjectContextSection";
import { cn, formatDate } from "../lib/utils";
import { instanceSettingsApi } from "../api/instanceSettings";
import { projectsApi } from "../api/projects";
import { secretsApi } from "../api/secrets";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { NativeSelect } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Info,
  Loader2,
  Lock,
  Trash2,
  Unlock,
} from "lucide-react";
import { ChoosePathButton } from "./PathInstructionsModal";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { DraftInput, HintIcon } from "./agent-config-primitives";
import { InlineEditor } from "./InlineEditor";
import { EnvironmentVariablesEditor } from "./environment-variables-editor";
import { QueryErrorState, useQueryView } from "./QueryView";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ProjectAccessMembers } from "./ProjectAccessMembers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";

import { Checkbox } from "@/components/ui/checkbox";

export type ProjectPropertiesSection = "all" | "general" | "repositories";

interface ProjectPropertiesProps {
  project: Project;
  section?: ProjectPropertiesSection;
  iconPicker?: ReactNode;
  repositories?: ReactNode;
  onUpdate?: (data: Record<string, unknown>) => void;
  onFieldUpdate?: (field: ProjectConfigFieldKey, data: Record<string, unknown>) => void;
  getFieldSaveState?: (field: ProjectConfigFieldKey) => ProjectFieldSaveState;
  onArchive?: (archived: boolean) => void;
  archivePending?: boolean;
  onDelete?: (deleteFiles: boolean) => void;
  deletePending?: boolean;
}

export type ProjectFieldSaveState = "idle" | "saving" | "saved" | "error";
export type ProjectConfigFieldKey =
  | "name"
  | "description"
  | "status"
  | "visibility"
  | "goals"
  | "env"
  | "execution_workspace_enabled"
  | "execution_workspace_default_mode"
  | "execution_workspace_shared_concurrency"
  | "execution_workspace_base_ref"
  | "execution_workspace_branch_template"
  | "execution_workspace_worktree_parent_dir"
  | "execution_workspace_provision_command"
  | "execution_workspace_runtime_provision_command"
  | "execution_workspace_teardown_command";

const SHARED_WORKSPACE_CONCURRENCY_OPTIONS: {
  value: SharedWorkspaceConcurrency;
  label: string;
  help: string;
}[] = [
  {
    value: "auto",
    label: "Auto",
    help: "Concurrent runs on local/SSH runners; runs take turns in cloud environments.",
  },
  {
    value: "serialize",
    label: "Serialize",
    help: "Sandbox runs take turns in the shared project workspace. Local/SSH folders allow concurrent runs.",
  },
  {
    value: "allow",
    label: "Allow",
    help: "Runs never wait for the workspace; concurrent edits are possible.",
  },
];

const FIELD_INPUT_CLASS = `h-9 w-full rounded-md border ${uiStyle(
  "border-border bg-transparent px-3 text-sm outline-none focus:border-ring",
  "field-outline bg-transparent px-3 text-sm",
)}`;

const MONO_FIELD_INPUT_CLASS = `h-9 w-full rounded-md border ${uiStyle(
  "border-border bg-transparent px-3 text-xs font-mono outline-none focus:border-ring",
  "field-outline bg-transparent px-3 text-xs font-mono",
)}`;

function SaveIndicator({ state }: { state: ProjectFieldSaveState }) {
  if (state === "saving") {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        Saving
      </span>
    );
  }
  if (state === "saved") {
    return (
      <span className={`inline-flex items-center gap-1 text-xs ${uiStyle("text-green-600 dark:text-green-400", "text-success")}`}>
        <Check className="h-3 w-3" aria-hidden="true" />
        Saved
      </span>
    );
  }
  if (state === "error") {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-destructive">
        <AlertCircle className="h-3 w-3" aria-hidden="true" />
        Failed
      </span>
    );
  }
  return null;
}

function SettingsSection({
  title,
  hint,
  status,
  action,
  tone = "default",
  children,
  "data-testid": testId,
}: {
  title: string;
  hint?: string;
  status?: ProjectFieldSaveState;
  action?: ReactNode;
  tone?: "default" | "danger";
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <section className="space-y-4" data-testid={testId}>
      <div className="flex items-center gap-2">
        <h2
          className={cn(
            "text-xs font-medium uppercase tracking-wide",
            tone === "danger" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {title}
        </h2>
        {action}
        {hint ? <HintIcon text={hint} ariaLabel={`${title} help`} /> : null}
        {status ? <SaveIndicator state={status} /> : null}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function SettingsField({
  label,
  state = "idle",
  helper,
  children,
}: {
  label: string;
  state?: ProjectFieldSaveState;
  helper?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <SaveIndicator state={state} />
      </div>
      {children}
      {helper ? <p className="text-xs text-muted-foreground">{helper}</p> : null}
    </div>
  );
}

function ArchiveDangerZone({
  project,
  onArchive,
  archivePending,
}: {
  project: Project;
  onArchive: (archived: boolean) => void;
  archivePending?: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const isArchive = !project.archivedAt;
  const action = isArchive ? "Archive" : "Unarchive";

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{action} this project</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {archivePending ? (
          <Button size="sm" variant="destructive" disabled>
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            {isArchive ? "Archiving..." : "Unarchiving..."}
          </Button>
        ) : confirming ? (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                setConfirming(false);
                onArchive(isArchive);
              }}
            >
              Confirm {action.toLowerCase()}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="destructive"
            onClick={() => setConfirming(true)}
          >
            {isArchive ? (
              <Archive className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ArchiveRestore className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {action} project
          </Button>
        )}
      </div>
    </div>
  );
}

function DeleteDangerZone({
  project,
  onDelete,
  deletePending,
}: {
  project: Project;
  onDelete: (deleteFiles: boolean) => void;
  deletePending?: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleteFiles, setDeleteFiles] = useState(false);

  return (
    <div className="flex flex-col gap-(--sz-12px) rounded-md border border-destructive/40 bg-destructive/5 p-(--sz-16px)">
      <p className="text-sm text-muted-foreground">
        Permanently delete this project and its database records. This cannot be undone.
      </p>
      {confirming ? (
        <div className="flex flex-col gap-(--sz-12px)">
          <label className="flex items-center gap-(--sz-8px) text-sm text-muted-foreground">
            <Checkbox
              checked={deleteFiles}
              onCheckedChange={(checked) => setDeleteFiles(checked === true)}
              disabled={deletePending}
            />
            Also delete Paperclip-managed project workspace files
          </label>
          <div className="flex items-center gap-(--sz-8px)">
            <span className="text-sm text-destructive font-medium">
              Delete &ldquo;{project.name}&rdquo; permanently?
            </span>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => onDelete(deleteFiles)}
              disabled={deletePending}
            >
              {deletePending ? (
                <><Loader2 className="size-(--sz-12px) animate-spin mr-(--sz-4px)" />Deleting...</>
              ) : "Confirm delete"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setConfirming(false);
                setDeleteFiles(false);
              }}
              disabled={deletePending}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="destructive" onClick={() => setConfirming(true)}>
          <Trash2 className="size-(--sz-12px) mr-(--sz-4px)" />Delete project
        </Button>
      )}
    </div>
  );
}

export function ProjectProperties({
  project,
  section = "all",
  iconPicker,
  repositories,
  onUpdate,
  onFieldUpdate,
  getFieldSaveState,
  onArchive,
  archivePending,
  onDelete,
  deletePending,
}: ProjectPropertiesProps) {
  const showGeneral = section === "all" || section === "general";
  const showRepositories = section === "all" || section === "repositories";
  const { visible: workspaceIsolationControlsVisible } = useWorkspaceIsolationControls();
  const { selectedCompanyId } = useCompany();
  const { data: privacySession } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: showGeneral,
  });
  const { data: privacyAccess } = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: showGeneral,
  });
  const canManagePrivacy = canManageProjectPrivacy(
    project,
    privacySession?.user?.id ?? privacySession?.session?.userId ?? null,
    privacyAccess,
  );
  const queryClient = useQueryClient();
  const [openProjectConfirmationProjectId, setOpenProjectConfirmationProjectId] = useState<string | null>(null);
  const [privateProjectConfirmationProjectId, setPrivateProjectConfirmationProjectId] = useState<string | null>(null);
  const openProjectConfirmation = openProjectConfirmationProjectId === project.id;
  const privateProjectConfirmation = privateProjectConfirmationProjectId === project.id;
  const [executionWorkspaceAdvancedOpen, setExecutionWorkspaceAdvancedOpen] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<"local" | null>(null);
  const [workspaceCwd, setWorkspaceCwd] = useState("");
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(project.name);
  const syncedProjectRef = useRef({ id: project.id, name: project.name });

  useEffect(() => {
    const prev = syncedProjectRef.current;
    if (prev.id !== project.id || prev.name !== project.name) {
      syncedProjectRef.current = { id: project.id, name: project.name };
      setNameDraft(project.name);
    }
  }, [project.id, project.name]);

  const commitField = (field: ProjectConfigFieldKey, data: Record<string, unknown>) => {
    if (onFieldUpdate) {
      onFieldUpdate(field, data);
      return;
    }
    onUpdate?.(data);
  };
  const fieldState = (field: ProjectConfigFieldKey): ProjectFieldSaveState => getFieldSaveState?.(field) ?? "idle";

  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
    enabled: showRepositories,
  });
  const { data: availableSecrets = [] } = useQuery({
    queryKey: selectedCompanyId ? queryKeys.secrets.list(selectedCompanyId) : ["secrets", "none"],
    queryFn: ({ signal }) => secretsApi.list(selectedCompanyId!, { signal }),
    enabled: showRepositories && Boolean(selectedCompanyId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const { data: userSecretDefinitions = [] } = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.secrets.userDefinitions(selectedCompanyId)
      : ["user-secret-definitions", "none"],
    queryFn: () => secretsApi.listUserSecretDefinitions(selectedCompanyId!),
    enabled: showRepositories && Boolean(selectedCompanyId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const createSecret = useMutation({
    mutationFn: (input: { name: string; value: string }) => {
      if (!selectedCompanyId) throw new Error("Select an organization to create secrets");
      return secretsApi.create(selectedCompanyId, input);
    },
    onSuccess: () => {
      if (!selectedCompanyId) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(selectedCompanyId) });
    },
  });
  const rotateSecret = useMutation({
    mutationFn: (input: { secretId: string; value: string }) =>
      secretsApi.rotate(input.secretId, { value: input.value }),
    onSuccess: () => {
      if (!selectedCompanyId) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(selectedCompanyId) });
    },
  });

  const providerConfiguration = project.workspaceProvider;
  const projectStoragePluginId = project.executionWorkspacePolicy?.storageProviderPluginId ?? null;
  const showStorageAvailability = Boolean(projectStoragePluginId || providerConfiguration?.providers.length);
  const storagePluginUnavailable = Boolean(
    projectStoragePluginId &&
      !providerConfiguration?.providers.some((provider) => provider.id === projectStoragePluginId),
  );
  const projectEnvironments = useQuery({
    queryKey: queryKeys.projects.environments(project.companyId),
    queryFn: ({ signal }) => projectsApi.environmentOptions(project.companyId, { signal }),
    enabled: showRepositories && Boolean(project.companyId) && showStorageAvailability && !storagePluginUnavailable,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const projectEnvironmentView = useQueryView(projectEnvironments);

  const workspaces = project.workspaces ?? [];
  const codebase = project.codebase;
  const primaryCodebaseWorkspace = project.primaryWorkspace ?? null;
  const hasAdditionalLegacyWorkspaces = workspaces.some(
    (workspace) => workspace.id !== primaryCodebaseWorkspace?.id && !workspace.metadata?.githubRepositoryId,
  );
  const storedExecutionWorkspacePolicy = project.executionWorkspacePolicy ?? null;
  const executionWorkspacePolicy = providerConfiguration?.effectivePolicy ?? storedExecutionWorkspacePolicy;
  const executionWorkspacesEnabled = executionWorkspacePolicy?.enabled === true;
  const isolatedWorkspacesEnabled = experimentalSettings?.enableIsolatedWorkspaces === true;
  const executionWorkspaceDefaultMode =
    executionWorkspacePolicy?.defaultMode === "isolated_workspace" ? "isolated_workspace" : "shared_workspace";
  const executionWorkspaceSharedConcurrency: SharedWorkspaceConcurrency =
    executionWorkspacePolicy?.sharedWorkspaceConcurrency ?? "auto";
  const executionWorkspaceStrategy = executionWorkspacePolicy?.workspaceStrategy ?? {
    type: "git_worktree",
    baseRef: "",
    branchTemplate: "",
    worktreeParentDir: "",
  };
  const managedSandboxOnly = experimentalSettings?.enableManagedSandboxOnly === true;
  const hideHostPaths = experimentalSettings === undefined || managedSandboxOnly;
  const storageEnvironmentNames =
    projectEnvironmentView.data?.groups
      .filter((group) => group.storageProviderPluginId === projectStoragePluginId)
      .flatMap((group) => group.environments.map((environment) => environment.name)) ?? [];

  const invalidateProject = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(project.id) });
    if (project.urlKey !== project.id) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(project.urlKey) });
    }
    if (selectedCompanyId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(selectedCompanyId) });
    }
  };

  const createWorkspace = useMutation({
    mutationFn: (data: Record<string, unknown>) => projectsApi.createWorkspace(project.id, data),
    onSuccess: () => {
      setWorkspaceCwd("");
      setWorkspaceMode(null);
      setWorkspaceError(null);
      invalidateProject();
    },
  });

  const removeWorkspace = useMutation({
    mutationFn: (workspaceId: string) => projectsApi.removeWorkspace(project.id, workspaceId),
    onSuccess: () => {
      setWorkspaceCwd("");
      setWorkspaceMode(null);
      setWorkspaceError(null);
      invalidateProject();
    },
  });

  const updateWorkspace = useMutation({
    mutationFn: ({ workspaceId, data }: { workspaceId: string; data: Record<string, unknown> }) =>
      projectsApi.updateWorkspace(project.id, workspaceId, data),
    onSuccess: () => {
      setWorkspaceCwd("");
      setWorkspaceMode(null);
      setWorkspaceError(null);
      invalidateProject();
    },
  });

  const updateExecutionWorkspacePolicy = (patch: Record<string, unknown>) => {
    if (!onUpdate && !onFieldUpdate) return;
    return {
      executionWorkspacePolicy: {
        enabled: executionWorkspacesEnabled,
        ...storedExecutionWorkspacePolicy,
        ...patch,
      },
    };
  };

  const isAbsolutePath = (value: string) => value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);

  const deriveSourceType = (cwd: string | null, repoUrl: string | null) => {
    if (repoUrl) return "git_repo";
    if (cwd) return "local_path";
    return undefined;
  };

  const persistCodebase = (patch: { cwd?: string | null; repoUrl?: string | null }) => {
    const nextCwd = patch.cwd !== undefined ? patch.cwd : codebase.localFolder;
    const nextRepoUrl = patch.repoUrl !== undefined ? patch.repoUrl : codebase.repoUrl;
    if (!nextCwd && !nextRepoUrl) {
      if (primaryCodebaseWorkspace) {
        removeWorkspace.mutate(primaryCodebaseWorkspace.id);
      }
      return;
    }

    const data: Record<string, unknown> = {
      ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
      ...(patch.repoUrl !== undefined ? { repoUrl: patch.repoUrl } : {}),
      ...(deriveSourceType(nextCwd, nextRepoUrl) ? { sourceType: deriveSourceType(nextCwd, nextRepoUrl) } : {}),
      isPrimary: true,
    };

    if (primaryCodebaseWorkspace) {
      updateWorkspace.mutate({ workspaceId: primaryCodebaseWorkspace.id, data });
      return;
    }

    createWorkspace.mutate(data);
  };

  const submitLocalWorkspace = () => {
    const cwd = workspaceCwd.trim();
    if (!cwd) {
      setWorkspaceError(null);
      persistCodebase({ cwd: null });
      return;
    }
    if (!isAbsolutePath(cwd)) {
      setWorkspaceError("Local folder must be a full absolute path.");
      return;
    }
    setWorkspaceError(null);
    persistCodebase({ cwd });
  };

  const clearLocalWorkspace = () => {
    const confirmed = window.confirm(
      codebase.repoUrl
        ? "Clear local folder from this workspace?"
        : "Delete this workspace local folder?",
    );
    if (!confirmed) return;
    persistCodebase({ cwd: null });
  };

  const canEdit = Boolean(onUpdate || onFieldUpdate);
  const nameSaveState = fieldState("name");
  const isNameSaving = nameSaveState === "saving";
  const trimmedNameDraft = nameDraft.trim();
  const canSaveName = trimmedNameDraft.length > 0 && trimmedNameDraft !== project.name && !isNameSaving;

  const handleSaveName = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSaveName) return;
    commitField("name", { name: trimmedNameDraft });
  };

  return (
    <div className="space-y-8">
      {showGeneral && (
        <>
          <AlertDialog
            open={openProjectConfirmation}
            onOpenChange={(open) => setOpenProjectConfirmationProjectId(open ? project.id : null)}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Open this project to the company?</AlertDialogTitle>
                <AlertDialogDescription>
                  Everyone in the company will be able to discover this project. Its private tasks stay private.
                  Members who only have access through this project will lose access to those tasks.
                  Share tasks directly first if you want them to keep access.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep private</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    if (openProjectConfirmationProjectId !== project.id) return;
                    setOpenProjectConfirmationProjectId(null);
                    commitField("visibility", { visibility: "open" });
                  }}
                >
                  Open to company
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog
            open={privateProjectConfirmation}
            onOpenChange={(open) => setPrivateProjectConfirmationProjectId(open ? project.id : null)}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Make this project private?</AlertDialogTitle>
                <AlertDialogDescription>
                  Only project members will be able to access this project. All existing tasks in this project
                  (and their subtasks) will become individually private and will stay private even if you reopen
                  the project later.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep open</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    if (privateProjectConfirmationProjectId !== project.id) return;
                    setPrivateProjectConfirmationProjectId(null);
                    commitField("visibility", { visibility: "private" });
                  }}
                >
                  Make private
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}

      {showGeneral && (
        <>
          <SettingsSection title="Identity">
            <SettingsField label="Name" state={nameSaveState}>
              {canEdit ? (
                <form className="flex items-center gap-3" onSubmit={handleSaveName}>
                  {iconPicker}
                  <input
                    type="text"
                    value={nameDraft}
                    onChange={(event) => setNameDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setNameDraft(project.name);
                      }
                    }}
                    disabled={isNameSaving}
                    aria-label="Project name"
                    className={cn(FIELD_INPUT_CLASS, "min-w-0 flex-1")}
                    placeholder="Project name"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    className="h-9 shrink-0"
                    disabled={!canSaveName}
                  >
                    {isNameSaving ? "Saving..." : "Save"}
                  </Button>
                </form>
              ) : (
                <div className="flex items-center gap-3">
                  {iconPicker}
                  <span className="text-sm text-foreground">{project.name}</span>
                </div>
              )}
            </SettingsField>

            <SettingsField label="Description" state={fieldState("description")}>
              {canEdit ? (
                <div
                  className={`min-h-18 rounded-md border ${uiStyle(
                    "border-border bg-transparent px-3 py-2",
                    "field-outline bg-transparent px-3 py-2",
                  )}`}
                >
                  <InlineEditor
                    value={project.description ?? ""}
                    onSave={(description) => commitField("description", { description })}
                    nullable
                    as="p"
                    className="text-sm text-foreground"
                    placeholder="Add a description..."
                    multiline
                  />
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {project.description?.trim() || "No description"}
                </p>
              )}
            </SettingsField>
          </SettingsSection>

          <SettingsSection
            title="Access"
            status={fieldState("visibility")}
            action={
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      aria-label={project.visibility === "private" ? "Open project to company" : "Make project private"}
                      aria-pressed={project.visibility === "private"}
                      data-testid="project-privacy-toggle"
                      disabled={!canManagePrivacy || !canEdit}
                      onClick={() => {
                        if (project.visibility === "private") {
                          setOpenProjectConfirmationProjectId(project.id);
                          return;
                        }
                        setPrivateProjectConfirmationProjectId(project.id);
                      }}
                    >
                      {project.visibility === "private" ? (
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {project.visibility === "private"
                    ? canManagePrivacy && canEdit
                      ? "Private project — click to open to company"
                      : "Private project"
                    : canManagePrivacy && canEdit
                      ? "Open to company — click to make private"
                      : "Open to company"}
                </TooltipContent>
              </Tooltip>
            }
          >
            <ProjectAccessMembers project={project} canManage={canManagePrivacy} />
          </SettingsSection>

          {onArchive || onDelete ? (
            <SettingsSection title="Danger zone" tone="danger">
              {onArchive && (
                <ArchiveDangerZone project={project} onArchive={onArchive} archivePending={archivePending} />
              )}
              {onDelete && (
                <DeleteDangerZone key={project.id} project={project} onDelete={onDelete} deletePending={deletePending} />
              )}
            </SettingsSection>
          ) : null}

          {project.targetDate ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span>Target date</span>
                <span className="text-foreground/80">{formatDate(project.targetDate)}</span>
              </span>
            </div>
          ) : null}
        </>
      )}

      {showRepositories && (
        <>
          {repositories ? (
            <>
              {showStorageAvailability ? (
                <SettingsSection title="Environment" data-testid="project-storage-availability">
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-foreground">Available in</div>
                    {storagePluginUnavailable ? (
                      <p role="alert" className="text-sm text-destructive">Storage plugin unavailable</p>
                    ) : projectEnvironmentView.kind === "loading" || projectEnvironmentView.kind === "reconnecting" ? (
                      <p role="status" className="text-sm text-muted-foreground">Loading environments…</p>
                    ) : projectEnvironmentView.kind === "error" ? (
                      <QueryErrorState
                        error={projectEnvironmentView.error}
                        size="inline"
                        action="load project environments"
                        onRetry={projectEnvironmentView.retry}
                        retrying={projectEnvironmentView.isFetching}
                      />
                    ) : (
                      <p className="text-sm text-foreground">
                        {storageEnvironmentNames.length ? storageEnvironmentNames.join(", ") : "No available environments"}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {providerConfiguration?.displayName ?? "Core / local"} workspace storage was chosen when this project was created and does not change.
                    </p>
                    {providerConfiguration?.error && !storagePluginUnavailable ? (
                      <p role="alert" className="text-xs text-destructive">{providerConfiguration.error}</p>
                    ) : null}
                  </div>
                </SettingsSection>
              ) : null}

              <div className="space-y-4">
                {repositories}
                <ProjectGitAuthorization key={`git-${project.id}`} project={project} />
                <ProjectContextSection
                  key={`context-${project.id}`}
                  project={project}
                  canEdit={Boolean(onUpdate || onFieldUpdate)}
                />
              </div>
            </>
          ) : (
            <div className="space-y-4">
              <ProjectContextSection
                key={`context-${project.id}`}
                project={project}
                canEdit={Boolean(onUpdate || onFieldUpdate)}
                includeRepositories
                environmentRow={
                  showStorageAvailability ? (
                    <div
                      data-testid="project-storage-availability"
                      className="flex flex-col gap-1.5 border-t border-border/70 px-3.5 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <Cloud
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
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
                              {providerConfiguration?.displayName ?? "Core / local"} workspace storage was chosen when this project was created and does not change.
                            </TooltipContent>
                          </Tooltip>
                        </div>
                        <div className="min-w-0 text-right">
                          {storagePluginUnavailable ? (
                            <span role="alert" className="text-xs text-destructive">
                              Storage plugin unavailable
                            </span>
                          ) : projectEnvironmentView.kind === "loading" ||
                            projectEnvironmentView.kind === "reconnecting" ? (
                            <span role="status" className="text-xs text-muted-foreground">
                              Loading environments…
                            </span>
                          ) : projectEnvironmentView.kind === "error" ? (
                            <QueryErrorState
                              error={projectEnvironmentView.error}
                              size="inline"
                              action="load project environments"
                              onRetry={projectEnvironmentView.retry}
                              retrying={projectEnvironmentView.isFetching}
                            />
                          ) : (
                            <span className="truncate text-xs font-medium text-muted-foreground">
                              {storageEnvironmentNames.length
                                ? storageEnvironmentNames.join(", ")
                                : "No available environments"}
                            </span>
                          )}
                        </div>
                      </div>
                      {providerConfiguration?.error && !storagePluginUnavailable ? (
                        <p role="alert" className="pl-6 text-xs text-destructive">
                          {providerConfiguration.error}
                        </p>
                      ) : null}
                    </div>
                  ) : null
                }
              />
              <ProjectGitAuthorization key={`git-${project.id}`} project={project} />
            </div>
          )}

          <SettingsSection title="Environment variables" status={fieldState("env")}>
            <EnvironmentVariablesEditor
              footerHint={null}
              value={project.env ?? {}}
              secrets={availableSecrets}
              userSecretDefinitions={userSecretDefinitions}
              onCreateSecret={async (name, value) => {
                const created = await createSecret.mutateAsync({ name, value });
                return created;
              }}
              onRotateSecret={(secretId, value) => rotateSecret.mutateAsync({ secretId, value })}
              onChange={(env) => commitField("env", { env: env ?? null })}
            />
          </SettingsSection>

          {(!hideHostPaths || (primaryCodebaseWorkspace?.runtimeServices?.length ?? 0) > 0) ? (
            <SettingsSection
              title="Local folder"
              hint={
                hideHostPaths
                  ? "Repo identifies the source of truth. Agents check it out in the platform-managed environment."
                  : "Repo identifies the source of truth. Local folder is the default place agents write code."
              }
            >
              <div className="space-y-3 rounded-md border border-border px-3.5 py-3">
                {hideHostPaths ? (
                  codebase.origin === "managed_checkout" ? (
                    <div className="text-xs text-muted-foreground">Paperclip-managed folder.</div>
                  ) : null
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="min-w-0 break-all font-mono text-xs text-foreground">
                        {codebase.effectiveLocalFolder}
                      </div>
                      {codebase.origin === "managed_checkout" && (
                        <div className="text-xs text-muted-foreground">Paperclip-managed folder</div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setWorkspaceMode("local");
                          setWorkspaceCwd(codebase.localFolder ?? "");
                          setWorkspaceError(null);
                        }}
                      >
                        {codebase.localFolder ? "Change folder" : "Set local folder"}
                      </Button>
                      {codebase.localFolder ? (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={clearLocalWorkspace}
                          aria-label="Clear local folder"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )}

                {!hideHostPaths && workspaceMode === "local" ? (
                  <div className="space-y-2 border-t border-border/60 pt-3">
                    <div className="flex items-center gap-2">
                      <input
                        className={MONO_FIELD_INPUT_CLASS}
                        value={workspaceCwd}
                        onChange={(e) => setWorkspaceCwd(e.target.value)}
                        placeholder="/absolute/path/to/workspace"
                      />
                      <ChoosePathButton />
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setWorkspaceMode(null);
                          setWorkspaceCwd("");
                          setWorkspaceError(null);
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        disabled={
                          (!workspaceCwd.trim() && !primaryCodebaseWorkspace) ||
                          createWorkspace.isPending ||
                          updateWorkspace.isPending
                        }
                        onClick={submitLocalWorkspace}
                      >
                        Save
                      </Button>
                    </div>
                  </div>
                ) : null}

                {hasAdditionalLegacyWorkspaces ? (
                  <p className="text-xs text-muted-foreground">
                    Additional legacy workspace records exist on this project. Paperclip is using the primary workspace as the codebase view.
                  </p>
                ) : null}

                {primaryCodebaseWorkspace?.runtimeServices && primaryCodebaseWorkspace.runtimeServices.length > 0 ? (
                  <div className="space-y-2 border-t border-border/60 pt-3">
                    {primaryCodebaseWorkspace.runtimeServices.map((service) => (
                      <div
                        key={service.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-foreground">{service.serviceName}</span>
                            <Badge
                              variant="ghost"
                              className={cn(
                                "px-1.5 text-(length:--text-nano) uppercase tracking-wide",
                                service.status === "running"
                                  ? uiStyle("bg-green-500/15 text-green-700 dark:text-green-300", "bg-success-surface text-success")
                                  : service.status === "failed"
                                    ? uiStyle("bg-red-500/15 text-red-700 dark:text-red-300", "bg-danger-surface text-destructive")
                                    : "bg-muted text-muted-foreground",
                              )}
                            >
                              {service.status}
                            </Badge>
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {service.url ? (
                              <a
                                href={service.url}
                                target="_blank"
                                rel="noreferrer"
                                className="hover:text-foreground hover:underline"
                              >
                                {service.url}
                              </a>
                            ) : (
                              service.command ?? "No URL"
                            )}
                          </div>
                          {service.exposure && service.exposure.state !== "removed" ? (
                            <div
                              className={cn(
                                "text-(length:--text-nano)",
                                service.exposure.state === "failed" || service.exposure.state === "cleanup_pending"
                                  ? "text-destructive"
                                  : "text-muted-foreground",
                              )}
                            >
                              HTTPS {service.exposure.state.replace("_", " ")}
                            </div>
                          ) : null}
                        </div>
                        <div className="whitespace-nowrap text-xs text-muted-foreground">
                          {service.lifecycle}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {workspaceError && <p className="text-xs text-destructive">{workspaceError}</p>}
              {createWorkspace.isError && ( // query-error-ok: mutation result
                <p className="text-xs text-destructive">Failed to save workspace.</p>
              )}
              {removeWorkspace.isError && ( // query-error-ok: mutation result
                <p className="text-xs text-destructive">Failed to delete workspace.</p>
              )}
              {updateWorkspace.isError && ( // query-error-ok: mutation result
                <p className="text-xs text-destructive">Failed to update workspace.</p>
              )}
            </SettingsSection>
          ) : null}

          {isolatedWorkspacesEnabled && workspaceIsolationControlsVisible ? (
            <SettingsSection
              title="Isolated checkouts"
              hint="Project-owned defaults for isolated task checkouts and execution workspace behavior."
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">Enable isolated task checkouts</span>
                    <SaveIndicator state={fieldState("execution_workspace_enabled")} />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Let tasks choose between the project&apos;s primary checkout and an isolated execution workspace.
                  </p>
                </div>
                {canEdit ? (
                  <ToggleSwitch
                    aria-label="Enable isolated task checkouts"
                    checked={executionWorkspacesEnabled}
                    onCheckedChange={() =>
                      commitField(
                        "execution_workspace_enabled",
                        updateExecutionWorkspacePolicy({ enabled: !executionWorkspacesEnabled })!,
                      )
                    }
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {executionWorkspacesEnabled ? "Enabled" : "Disabled"}
                  </span>
                )}
              </div>

              {executionWorkspacesEnabled ? (
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          Default new tasks to isolated checkout
                        </span>
                        <SaveIndicator state={fieldState("execution_workspace_default_mode")} />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        If disabled, new tasks stay on the project&apos;s primary checkout unless someone opts in.
                      </p>
                    </div>
                    <ToggleSwitch
                      aria-label="Default new tasks to isolated checkout"
                      checked={executionWorkspaceDefaultMode === "isolated_workspace"}
                      onCheckedChange={() =>
                        commitField(
                          "execution_workspace_default_mode",
                          updateExecutionWorkspacePolicy({
                            defaultMode:
                              executionWorkspaceDefaultMode === "isolated_workspace"
                                ? "shared_workspace"
                                : "isolated_workspace",
                          })!,
                        )
                      }
                    />
                  </div>

                  <SettingsField
                    label="Shared workspace concurrency"
                    state={fieldState("execution_workspace_shared_concurrency")}
                    helper={
                      SHARED_WORKSPACE_CONCURRENCY_OPTIONS.find(
                        (option) => option.value === executionWorkspaceSharedConcurrency,
                      )?.help
                    }
                  >
                    {canEdit ? (
                      <NativeSelect
                        aria-label="Shared workspace concurrency"
                        className="w-full max-w-sm"
                        value={executionWorkspaceSharedConcurrency}
                        onChange={(e) =>
                          commitField(
                            "execution_workspace_shared_concurrency",
                            updateExecutionWorkspacePolicy({
                              sharedWorkspaceConcurrency: e.target.value as SharedWorkspaceConcurrency,
                            })!,
                          )
                        }
                      >
                        {SHARED_WORKSPACE_CONCURRENCY_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </NativeSelect>
                    ) : (
                      <div className="text-sm">
                        {
                          SHARED_WORKSPACE_CONCURRENCY_OPTIONS.find(
                            (option) => option.value === executionWorkspaceSharedConcurrency,
                          )?.label
                        }
                      </div>
                    )}
                  </SettingsField>

                  <div className="pt-1">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                      onClick={() => setExecutionWorkspaceAdvancedOpen((open) => !open)}
                    >
                      {executionWorkspaceAdvancedOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      Advanced checkout settings
                    </button>
                  </div>

                  {executionWorkspaceAdvancedOpen ? (
                    <div className="space-y-4 rounded-md border border-border px-4 py-4">
                      <div className="text-xs text-muted-foreground">
                        Host-managed implementation: <span className="font-medium text-foreground">Git worktree</span>
                      </div>

                      <SettingsField label="Base ref" state={fieldState("execution_workspace_base_ref")}>
                        <DraftInput
                          value={executionWorkspaceStrategy.baseRef ?? ""}
                          onCommit={(value) =>
                            commitField("execution_workspace_base_ref", {
                              ...updateExecutionWorkspacePolicy({
                                workspaceStrategy: {
                                  ...executionWorkspaceStrategy,
                                  type: "git_worktree",
                                  baseRef: value || null,
                                },
                              })!,
                            })
                          }
                          immediate
                          className={MONO_FIELD_INPUT_CLASS}
                          placeholder="origin/main"
                        />
                      </SettingsField>

                      <SettingsField label="Branch template" state={fieldState("execution_workspace_branch_template")}>
                        <DraftInput
                          value={executionWorkspaceStrategy.branchTemplate ?? ""}
                          onCommit={(value) =>
                            commitField("execution_workspace_branch_template", {
                              ...updateExecutionWorkspacePolicy({
                                workspaceStrategy: {
                                  ...executionWorkspaceStrategy,
                                  type: "git_worktree",
                                  branchTemplate: value || null,
                                },
                              })!,
                            })
                          }
                          immediate
                          className={MONO_FIELD_INPUT_CLASS}
                          placeholder="{{issue.identifier}}-{{slug}}"
                        />
                      </SettingsField>

                      <SettingsField
                        label="Worktree parent dir"
                        state={fieldState("execution_workspace_worktree_parent_dir")}
                      >
                        <DraftInput
                          value={executionWorkspaceStrategy.worktreeParentDir ?? ""}
                          onCommit={(value) =>
                            commitField("execution_workspace_worktree_parent_dir", {
                              ...updateExecutionWorkspacePolicy({
                                workspaceStrategy: {
                                  ...executionWorkspaceStrategy,
                                  type: "git_worktree",
                                  worktreeParentDir: value || null,
                                },
                              })!,
                            })
                          }
                          immediate
                          className={MONO_FIELD_INPUT_CLASS}
                          placeholder=".paperclip/worktrees"
                        />
                      </SettingsField>

                      <SettingsField
                        label="Provision command"
                        state={fieldState("execution_workspace_provision_command")}
                      >
                        <DraftInput
                          value={executionWorkspaceStrategy.provisionCommand ?? ""}
                          onCommit={(value) =>
                            commitField("execution_workspace_provision_command", {
                              ...updateExecutionWorkspacePolicy({
                                workspaceStrategy: {
                                  ...executionWorkspaceStrategy,
                                  type: "git_worktree",
                                  provisionCommand: value || null,
                                },
                              })!,
                            })
                          }
                          immediate
                          className={MONO_FIELD_INPUT_CLASS}
                          placeholder="bash ./scripts/provision-worktree.sh"
                        />
                      </SettingsField>

                      <SettingsField
                        label="Runtime provision command"
                        state={fieldState("execution_workspace_runtime_provision_command")}
                        helper="Runs once before the first runtime-service start (heavy setup, e.g. DB seed). Leave empty to keep eager provisioning."
                      >
                        <DraftInput
                          value={executionWorkspaceStrategy.runtimeProvisionCommand ?? ""}
                          onCommit={(value) =>
                            commitField("execution_workspace_runtime_provision_command", {
                              ...updateExecutionWorkspacePolicy({
                                workspaceStrategy: {
                                  ...executionWorkspaceStrategy,
                                  type: "git_worktree",
                                  runtimeProvisionCommand: value || null,
                                },
                              })!,
                            })
                          }
                          immediate
                          className={MONO_FIELD_INPUT_CLASS}
                          placeholder="bash ./scripts/provision-worktree-runtime.sh"
                        />
                      </SettingsField>

                      <SettingsField
                        label="Teardown command"
                        state={fieldState("execution_workspace_teardown_command")}
                        helper="Provision runs inside the derived worktree before agent execution. Teardown is stored here for future cleanup flows."
                      >
                        <DraftInput
                          value={executionWorkspaceStrategy.teardownCommand ?? ""}
                          onCommit={(value) =>
                            commitField("execution_workspace_teardown_command", {
                              ...updateExecutionWorkspacePolicy({
                                workspaceStrategy: {
                                  ...executionWorkspaceStrategy,
                                  type: "git_worktree",
                                  teardownCommand: value || null,
                                },
                              })!,
                            })
                          }
                          immediate
                          className={MONO_FIELD_INPUT_CLASS}
                          placeholder="bash ./scripts/teardown-worktree.sh"
                        />
                      </SettingsField>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </SettingsSection>
          ) : null}
        </>
      )}
    </div>
  );
}
