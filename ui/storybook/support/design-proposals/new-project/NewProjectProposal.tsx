import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { PROJECT_COLORS, type ProjectIconName } from "@paperclipai/shared";
import {
  ArrowLeft,
  Check,
  Cloud,
  File as FileIcon,
  Folder as FolderIcon,
  FolderUp,
  GitBranch,
  Info,
  Layers,
  LockKeyhole,
  MessageCircle,
  Plus,
  RotateCcw,
  Settings2,
  Upload,
  X,
} from "lucide-react";
import { ProjectIconColorPicker } from "@/components/ProjectIconColorPicker";
import { ProjectTile } from "@/components/ProjectTile";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import {
  ArtifactKindIcon,
  ArtifactsPickerBody,
  ChatKindIcon,
  ChatsPickerBody,
  GitAuthorizationRow,
  GitHubConnectionPreview,
  RepoConfigFields,
  RepositorySearchList,
  type RepoPickerState,
} from "./ContextPickers";
import {
  formatBytes,
  POPULATED_PRESET,
  PROPOSAL_ARTIFACTS,
  PROPOSAL_CHATS,
  PROPOSAL_ENVIRONMENTS,
  PROPOSAL_GIT_AUTH_OPTIONS,
  PROPOSAL_REPOSITORIES,
  SAMPLE_UPLOADED_FILE,
  SAMPLE_UPLOADED_FOLDER,
  SUGGESTED_REPOSITORIES,
  type ProposalArtifactItem,
  type ProposalRepository,
  type SelectedProposalRepository,
  type UploadedContextItem,
} from "./fixtures";

export type NewProjectVariation = "unified" | "drilldown" | "compact";
export type NewProjectInitialSubsurface =
  | "none"
  | "icon-picker"
  | "context-menu"
  | "repo-picker"
  | "chats"
  | "artifacts"
  | "repo-config"
  | "github-connect";

export interface NewProjectProposalProps {
  variation?: NewProjectVariation;
  showVariationBar?: boolean;
  initialName?: string;
  initialIcon?: ProjectIconName | null;
  initialColor?: string | null;
  initialDescription?: string;
  initialEnvironmentId?: string;
  initialRepoIds?: string[];
  initialChatIds?: string[];
  initialArtifactIds?: string[];
  initialUploads?: UploadedContextItem[];
  initialRepoState?: RepoPickerState;
  initialSubsurface?: NewProjectInitialSubsurface;
  initialPreset?: "empty" | "populated" | "private" | "disconnected";
}

const VARIATION_META: Record<NewProjectVariation, { label: string; shortLabel: string; summary: string }> = {
  unified: {
    label: "A · Unified Context Panel",
    shortLabel: "A · Unified",
    summary: "Single context card with + menu, searchable repo popover, and stacked Chats / Artifacts dialogs.",
  },
  drilldown: {
    label: "B · Inline Drill-Down",
    shortLabel: "B · Drill-down",
    summary: "Zero stacked modals — Repos, Repo config, Chats, and Artifacts transition cleanly inside the dialog.",
  },
  compact: {
    label: "C · Compact Operator Chips",
    shortLabel: "C · Compact",
    summary: "Quick-add pills beside +, inline searchable branch & default controls on repo rows, and compact suggested chips.",
  },
};

function buildInitialRepos(ids?: string[]): SelectedProposalRepository[] {
  if (!ids?.length) return [];
  return ids
    .map((id) => PROPOSAL_REPOSITORIES.find((repo) => repo.id === id))
    .filter((repo): repo is ProposalRepository => Boolean(repo))
    .map((repo) => ({ repo, baseRef: repo.defaultBranch }));
}

export function NewProjectProposal({
  variation: initialVariation = "unified",
  showVariationBar = false,
  initialName,
  initialIcon,
  initialColor,
  initialDescription,
  initialEnvironmentId,
  initialRepoIds,
  initialChatIds,
  initialArtifactIds,
  initialUploads,
  initialRepoState = "ready",
  initialSubsurface = "none",
  initialPreset,
}: NewProjectProposalProps) {
  const preset = initialPreset === "populated" ? POPULATED_PRESET : null;

  const [variation, setVariation] = useState<NewProjectVariation>(initialVariation);
  const [open, setOpen] = useState(true);
  const [created, setCreated] = useState(false);

  const [name, setName] = useState(initialName ?? preset?.name ?? "");
  const [icon, setIcon] = useState<ProjectIconName | null>(initialIcon ?? preset?.icon ?? null);
  const [color, setColor] = useState<string | null>(initialColor ?? preset?.color ?? null);
  const [description, setDescription] = useState(initialDescription ?? preset?.description ?? "");
  const [environmentId, setEnvironmentId] = useState(
    initialEnvironmentId ?? preset?.environmentId ?? PROPOSAL_ENVIRONMENTS[0]!.id,
  );

  const [repos, setRepos] = useState<SelectedProposalRepository[]>(() => {
    if (initialRepoIds) return buildInitialRepos(initialRepoIds);
    if (initialPreset === "private") return buildInitialRepos(["1002", "1005"]);
    if (preset) return buildInitialRepos(preset.repoIds);
    return [];
  });
  const [defaultRepoId, setDefaultRepoId] = useState<string | null>(() => {
    const first = initialRepoIds?.[0] ?? (initialPreset === "private" ? "1002" : preset?.repoIds[0]);
    return first ?? null;
  });
  const [gitGrantId, setGitGrantId] = useState(() =>
    initialPreset === "populated" ? PROPOSAL_GIT_AUTH_OPTIONS[0]!.grantId : "",
  );
  const [repoState, setRepoState] = useState<RepoPickerState>(
    initialPreset === "disconnected" ? "disconnected" : initialRepoState,
  );
  const [refreshingRepos, setRefreshingRepos] = useState(false);

  const [chatIds, setChatIds] = useState<string[]>(initialChatIds ?? preset?.chatIds ?? []);
  const [artifactsCatalog, setArtifactsCatalog] = useState<ProposalArtifactItem[]>(PROPOSAL_ARTIFACTS);
  const [artifactIds, setArtifactIds] = useState<string[]>(initialArtifactIds ?? preset?.artifactIds ?? []);
  const [uploads, setUploads] = useState<UploadedContextItem[]>(initialUploads ?? preset?.uploads ?? []);
  const [draggingFiles, setDraggingFiles] = useState(false);

  const [contextMenuOpen, setContextMenuOpen] = useState(initialSubsurface === "context-menu");
  const [repoPopoverOpen, setRepoPopoverOpen] = useState(
    initialSubsurface === "repo-picker" && initialVariation !== "drilldown",
  );
  const [chatsDialogOpen, setChatsDialogOpen] = useState(
    initialSubsurface === "chats" && initialVariation !== "drilldown",
  );
  const [artifactsDialogOpen, setArtifactsDialogOpen] = useState(
    initialSubsurface === "artifacts" && initialVariation !== "drilldown",
  );
  const [connectingGitHub, setConnectingGitHub] = useState(initialSubsurface === "github-connect");

  const [drillView, setDrillView] = useState<"main" | "repos" | "chats" | "artifacts" | "repo-config">(() => {
    if (initialVariation !== "drilldown") return "main";
    if (initialSubsurface === "repo-picker") return "repos";
    if (initialSubsurface === "chats") return "chats";
    if (initialSubsurface === "artifacts") return "artifacts";
    if (initialSubsurface === "repo-config") return "repo-config";
    return "main";
  });
  const [configuringRepoId, setConfiguringRepoId] = useState<string | null>(() =>
    initialSubsurface === "repo-config" ? (initialRepoIds?.[0] ?? preset?.repoIds[0] ?? "1001") : null,
  );
  const [openRepoConfigPopoverId, setOpenRepoConfigPopoverId] = useState<string | null>(() =>
    initialSubsurface === "repo-config" && initialVariation !== "drilldown"
      ? (initialRepoIds?.[0] ?? preset?.repoIds[0] ?? "1001")
      : null,
  );

  const nameInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute("webkitdirectory", "");
      folderInputRef.current.setAttribute("directory", "");
    }
  }, []);

  const selectedEnv = useMemo(
    () => PROPOSAL_ENVIRONMENTS.find((env) => env.id === environmentId) ?? PROPOSAL_ENVIRONMENTS[0]!,
    [environmentId],
  );

  const environmentGroups = useMemo(() => {
    const byGroup = new Map<string, typeof PROPOSAL_ENVIRONMENTS>();
    for (const env of PROPOSAL_ENVIRONMENTS) {
      const list = byGroup.get(env.groupLabel) ?? [];
      list.push(env);
      byGroup.set(env.groupLabel, list);
    }
    return [...byGroup.entries()].map(([groupLabel, envs]) => ({
      id: groupLabel,
      label: groupLabel,
      options: envs.map((env) => ({
        key: env.id,
        value: env.id,
        label: env.name,
        searchText: `${env.description} ${env.storageLabel}`,
        env,
      })),
    }));
  }, []);

  const selectedRepoIds = useMemo(() => new Set(repos.map((entry) => entry.repo.id)), [repos]);
  const suggestedRepos = useMemo(
    () => SUGGESTED_REPOSITORIES.filter((repo) => !selectedRepoIds.has(repo.id)),
    [selectedRepoIds],
  );

  const effectiveDefaultRepoId = useMemo(() => {
    if (repos.length < 2) return null;
    if (defaultRepoId && repos.some((entry) => entry.repo.id === defaultRepoId)) return defaultRepoId;
    return repos[0]?.repo.id ?? null;
  }, [defaultRepoId, repos]);

  const privateRepoIds = useMemo(
    () => repos.filter((entry) => entry.repo.private).map((entry) => entry.repo.id),
    [repos],
  );
  const needsGitConsent = selectedEnv.requiresGitAuthorization && privateRepoIds.length > 0;
  const canSubmit = Boolean(name.trim()) && (!needsGitConsent || Boolean(gitGrantId));

  const selectedChats = useMemo(
    () => PROPOSAL_CHATS.filter((chat) => chatIds.includes(chat.id)),
    [chatIds],
  );
  const selectedArtifacts = useMemo(
    () => artifactsCatalog.filter((artifact) => artifactIds.includes(artifact.id)),
    [artifactIds, artifactsCatalog],
  );

  const hasContextItems = repos.length > 0 || uploads.length > 0 || selectedChats.length > 0 || selectedArtifacts.length > 0;

  function applyPreset(next: "empty" | "populated" | "private" | "disconnected") {
    setCreated(false);
    setDrillView("main");
    setConnectingGitHub(false);
    setGitGrantId("");
    if (next === "empty") {
      setName("");
      setIcon(null);
      setColor(null);
      setDescription("");
      setEnvironmentId(PROPOSAL_ENVIRONMENTS[0]!.id);
      setRepos([]);
      setDefaultRepoId(null);
      setChatIds([]);
      setArtifactIds([]);
      setUploads([]);
      setRepoState("ready");
      return;
    }
    if (next === "populated") {
      setName(POPULATED_PRESET.name);
      setIcon(POPULATED_PRESET.icon);
      setColor(POPULATED_PRESET.color);
      setDescription(POPULATED_PRESET.description);
      setEnvironmentId(POPULATED_PRESET.environmentId);
      setRepos(buildInitialRepos(POPULATED_PRESET.repoIds));
      setDefaultRepoId(POPULATED_PRESET.repoIds[0] ?? null);
      setChatIds(POPULATED_PRESET.chatIds);
      setArtifactIds(POPULATED_PRESET.artifactIds);
      setUploads(POPULATED_PRESET.uploads);
      setGitGrantId(PROPOSAL_GIT_AUTH_OPTIONS[0]!.grantId);
      setRepoState("ready");
      return;
    }
    if (next === "private") {
      setName("Cloud security");
      setIcon("shield");
      setColor(PROJECT_COLORS[0]);
      setDescription("Audit private deployment pipelines and plugin credentials.");
      setEnvironmentId("env-cloud-default");
      setRepos(buildInitialRepos(["1002", "1005"]));
      setDefaultRepoId("1002");
      setChatIds([]);
      setArtifactIds(["art-1"]);
      setUploads([]);
      setGitGrantId("");
      setRepoState("ready");
      return;
    }
    setName("Platform onboarding");
    setIcon("rocket");
    setColor(PROJECT_COLORS[9]);
    setDescription("");
    setEnvironmentId("env-cloud-default");
    setRepos([]);
    setDefaultRepoId(null);
    setChatIds([]);
    setArtifactIds([]);
    setUploads([]);
    setRepoState("disconnected");
  }

  function addRepository(repo: ProposalRepository) {
    setRepos((prev) => {
      if (prev.some((entry) => entry.repo.id === repo.id)) return prev;
      const next = [...prev, { repo, baseRef: repo.defaultBranch }];
      if (next.length === 1) setDefaultRepoId(repo.id);
      return next;
    });
  }

  function toggleRepository(repo: ProposalRepository) {
    if (selectedRepoIds.has(repo.id)) {
      removeRepository(repo.id);
    } else {
      addRepository(repo);
    }
  }

  function removeRepository(repoId: string) {
    setRepos((prev) => prev.filter((entry) => entry.repo.id !== repoId));
    if (defaultRepoId === repoId) setDefaultRepoId(null);
    if (configuringRepoId === repoId) {
      setConfiguringRepoId(null);
      if (drillView === "repo-config") setDrillView("main");
    }
  }

  function updateRepoBranch(repoId: string, branch: string) {
    setRepos((prev) =>
      prev.map((entry) => (entry.repo.id === repoId ? { ...entry, baseRef: branch } : entry)),
    );
  }

  function triggerRefreshRepos() {
    setRefreshingRepos(true);
    window.setTimeout(() => setRefreshingRepos(false), 450);
  }

  function openRepoPicker() {
    setContextMenuOpen(false);
    if (variation === "drilldown") {
      setDrillView("repos");
    } else {
      setRepoPopoverOpen(true);
    }
  }

  function openChatsPicker() {
    setContextMenuOpen(false);
    if (variation === "drilldown") {
      setDrillView("chats");
    } else {
      setChatsDialogOpen(true);
    }
  }

  function openArtifactsPicker() {
    setContextMenuOpen(false);
    if (variation === "drilldown") {
      setDrillView("artifacts");
    } else {
      setArtifactsDialogOpen(true);
    }
  }

  function openFileUpload() {
    setContextMenuOpen(false);
    fileInputRef.current?.click();
  }

  function openFolderUpload() {
    setContextMenuOpen(false);
    folderInputRef.current?.click();
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    if (!files.length) return;
    const added: UploadedContextItem[] = files.map((file, idx) => ({
      id: `upload-file-${Date.now()}-${idx}`,
      kind: "file",
      name: file.name,
      detail: formatBytes(file.size),
      fileCount: 1,
    }));
    setUploads((prev) => [...prev, ...added]);
    event.target.value = "";
  }

  function handleFolderInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    if (!files.length) return;
    const firstPath = (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || files[0]!.name;
    const folderName = firstPath.includes("/") ? `${firstPath.split("/")[0]}/` : `${firstPath}/`;
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    setUploads((prev) => [
      ...prev,
      {
        id: `upload-folder-${Date.now()}`,
        kind: "folder",
        name: folderName,
        detail: `${files.length} ${files.length === 1 ? "file" : "files"} · ${formatBytes(totalBytes)}`,
        fileCount: files.length,
      },
    ]);
    event.target.value = "";
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDraggingFiles(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (!files.length) return;
    const added: UploadedContextItem[] = files.map((file, idx) => ({
      id: `drop-file-${Date.now()}-${idx}`,
      kind: "file",
      name: file.name,
      detail: formatBytes(file.size),
      fileCount: 1,
    }));
    setUploads((prev) => [...prev, ...added]);
  }

  function addSampleUpload(kind: "file" | "folder") {
    const sample = kind === "file" ? SAMPLE_UPLOADED_FILE : SAMPLE_UPLOADED_FOLDER;
    setUploads((prev) => {
      if (prev.some((item) => item.id === sample.id)) {
        return [
          ...prev,
          {
            ...sample,
            id: `${sample.id}-${prev.length + 1}`,
            name: kind === "file" ? `notes-${prev.length + 1}.md` : `fixtures-${prev.length + 1}/`,
          },
        ];
      }
      return [...prev, sample];
    });
  }

  function handleAddArtifactLink(url: string) {
    const id = `art-link-${Date.now()}`;
    const label = url.replace(/^https?:\/\//i, "").slice(0, 48);
    const createdArtifact: ProposalArtifactItem = {
      id,
      title: label,
      kind: "doc",
      kindLabel: "Link",
      updatedLabel: "Just now",
      url,
    };
    setArtifactsCatalog((prev) => [createdArtifact, ...prev]);
    setArtifactIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }

  const configuringRepo = repos.find((entry) => entry.repo.id === configuringRepoId) ?? null;

  const preventDismissFromProposalBar = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-proposal-bar]")) {
      event.preventDefault();
    }
  };

  return (
    <div className="relative flex min-h-screen flex-col bg-background text-foreground">
      {showVariationBar && (
        <div
          data-proposal-bar=""
          className="pointer-events-auto sticky top-0 z-60 flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card/95 px-4 py-2.5 backdrop-blur-sm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Variations
            </span>
            <div className="inline-flex items-center rounded-md border border-border bg-muted/50 p-0.5" role="group" aria-label="New project variations">
              {(["unified", "drilldown", "compact"] as const).map((key) => {
                const active = variation === key;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setVariation(key);
                      setDrillView("main");
                      setRepoPopoverOpen(false);
                      setChatsDialogOpen(false);
                      setArtifactsDialogOpen(false);
                      setOpen(true);
                    }}
                    className={cn(
                      "cursor-pointer rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {VARIATION_META[key].shortLabel}
                  </button>
                );
              })}
            </div>
            <span className="hidden text-xs text-muted-foreground 2xl:inline">
              {VARIATION_META[variation].summary}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="outline" size="xs" onClick={() => applyPreset("empty")}>
              Empty
            </Button>
            <Button type="button" variant="outline" size="xs" onClick={() => applyPreset("populated")}>
              Populated
            </Button>
            <Button type="button" variant="outline" size="xs" onClick={() => applyPreset("private")}>
              Private repo
            </Button>
            <Button type="button" variant="outline" size="xs" onClick={() => applyPreset("disconnected")}>
              No GitHub
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => addSampleUpload("file")}>
              + Sample file
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => addSampleUpload("folder")}>
              + Sample folder
            </Button>
          </div>
        </div>
      )}

      {/* Realistic sidebar + Projects backdrop behind the modal */}
      <div className="flex flex-1">
        <aside className="hidden w-56 shrink-0 border-r border-border bg-sidebar p-4 md:flex md:flex-col md:gap-2">
          <span className="px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Projects
          </span>
          <div className="flex flex-col gap-0.5">
            {[
              { title: "Paperclip Core", color: PROJECT_COLORS[0], icon: "layers" as const },
              { title: "Cloud Infrastructure", color: PROJECT_COLORS[7], icon: "shield" as const },
              { title: "Marketing Website", color: PROJECT_COLORS[4], icon: "globe" as const },
              { title: "API Performance", color: PROJECT_COLORS[2], icon: "sparkles" as const },
            ].map((proj) => (
              <div
                key={proj.title}
                className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm font-medium text-foreground/80"
              >
                <ProjectTile color={proj.color} icon={proj.icon} size="xs" />
                <span className="truncate">{proj.title}</span>
              </div>
            ))}
          </div>
        </aside>

        <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-6 py-10">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-semibold tracking-tight">Projects</h1>
              <p className="text-sm text-muted-foreground">
                Group tasks, repositories, files, and context into focused workspaces.
              </p>
            </div>
            <Button
              type="button"
              onClick={() => {
                setCreated(false);
                setOpen(true);
              }}
            >
              <Plus className="size-4" />
              New project
            </Button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {[
              { title: "Paperclip Core", color: PROJECT_COLORS[0], icon: "layers" as const, meta: "2 repos · 14 tasks" },
              { title: "Cloud Infrastructure", color: PROJECT_COLORS[7], icon: "shield" as const, meta: "1 repo · 6 tasks" },
              { title: "Marketing Website", color: PROJECT_COLORS[4], icon: "globe" as const, meta: "1 repo · 4 tasks" },
            ].map((proj) => (
              <div
                key={proj.title}
                className="flex items-center gap-3 rounded-lg border border-border bg-card p-4"
              >
                <ProjectTile color={proj.color} icon={proj.icon} size="md" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{proj.title}</p>
                  <p className="text-xs text-muted-foreground">{proj.meta}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Hidden native inputs for direct file & folder upload */}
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

      {/* Primary New Project Dialog */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className={cn(
            "flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-lg",
            showVariationBar && "mt-6",
          )}
          onPointerDownOutside={preventDismissFromProposalBar}
          onInteractOutside={preventDismissFromProposalBar}
          onOpenAutoFocus={(event) => {
            if (initialSubsurface !== "none") {
              event.preventDefault();
              return;
            }
            event.preventDefault();
            nameInputRef.current?.focus();
          }}
        >
          {connectingGitHub ? (
            <div className="min-h-0 overflow-y-auto p-5">
              <DialogTitle className="sr-only">Connect GitHub</DialogTitle>
              <GitHubConnectionPreview
                onCancel={() => setConnectingGitHub(false)}
                onComplete={() => {
                  setRepoState("ready");
                  setConnectingGitHub(false);
                }}
              />
            </div>
          ) : created ? (
            <div className="flex flex-col gap-4 p-6">
              <DialogTitle className="sr-only">Project created preview</DialogTitle>
              <div className="flex items-center gap-3">
                <ProjectTile color={color} icon={icon} size="lg" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate text-lg font-semibold text-foreground">{name}</h2>
                    <Badge variant="secondary" className="gap-1">
                      <Check className="size-3" />
                      Preview created
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Environment: {selectedEnv.name} · {VARIATION_META[variation].shortLabel}
                  </p>
                </div>
              </div>
              {description.trim() && (
                <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
                  {description}
                </p>
              )}
              <dl className="grid grid-cols-2 gap-2 rounded-lg border border-border p-3 text-xs">
                <div>
                  <dt className="text-muted-foreground">Repositories</dt>
                  <dd className="mt-0.5 font-medium text-foreground">
                    {repos.length === 0 ? "None" : repos.map((r) => `${r.repo.fullName} (${r.baseRef})`).join(", ")}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Uploads</dt>
                  <dd className="mt-0.5 font-medium text-foreground">
                    {uploads.length === 0 ? "None" : uploads.map((u) => u.name).join(", ")}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Chats & tasks</dt>
                  <dd className="mt-0.5 font-medium text-foreground">{selectedChats.length} linked</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Artifacts</dt>
                  <dd className="mt-0.5 font-medium text-foreground">{selectedArtifacts.length} linked</dd>
                </div>
              </dl>
              <div className="flex items-center justify-between gap-2 pt-2">
                <Button type="button" variant="ghost" onClick={() => applyPreset("empty")}>
                  <RotateCcw className="size-3.5" />
                  Start fresh
                </Button>
                <Button type="button" onClick={() => setCreated(false)}>
                  Back to draft
                </Button>
              </div>
            </div>
          ) : variation === "drilldown" && drillView !== "main" ? (
            <div className="flex min-h-0 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-5 py-4">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Back to new project"
                    onClick={() => setDrillView("main")}
                  >
                    <ArrowLeft className="size-4" />
                  </Button>
                  <DialogTitle className="text-base font-semibold">
                    {drillView === "repos"
                      ? "Add repositories"
                      : drillView === "chats"
                        ? "Add chats"
                        : drillView === "artifacts"
                          ? "Add an artifact"
                          : "Repository configuration"}
                  </DialogTitle>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close new project"
                  onClick={() => setOpen(false)}
                >
                  <X className="size-4" />
                </Button>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
                {drillView === "repos" && (
                  <RepositorySearchList
                    available={PROPOSAL_REPOSITORIES}
                    selectedIds={selectedRepoIds}
                    state={repoState}
                    onToggleRepo={toggleRepository}
                    onConnectGitHub={() => setConnectingGitHub(true)}
                    onRefresh={triggerRefreshRepos}
                    refreshing={refreshingRepos}
                    onRetry={() => setRepoState("ready")}
                    mode="inline"
                    onDone={() => setDrillView("main")}
                  />
                )}
                {drillView === "chats" && (
                  <ChatsPickerBody
                    chats={PROPOSAL_CHATS}
                    initialSelectedIds={chatIds}
                    onCancel={() => setDrillView("main")}
                    onConfirm={(nextIds) => {
                      setChatIds(nextIds);
                      setDrillView("main");
                    }}
                  />
                )}
                {drillView === "artifacts" && (
                  <ArtifactsPickerBody
                    artifacts={artifactsCatalog}
                    initialSelectedIds={artifactIds}
                    onCancel={() => setDrillView("main")}
                    onConfirm={(nextIds) => {
                      setArtifactIds(nextIds);
                      setDrillView("main");
                    }}
                    onAddLink={handleAddArtifactLink}
                  />
                )}
                {drillView === "repo-config" && configuringRepo && (
                  <div className="flex flex-col gap-4">
                    <RepoConfigFields
                      entry={configuringRepo}
                      isDefault={effectiveDefaultRepoId === configuringRepo.repo.id}
                      canSetDefault={repos.length > 1}
                      onSetDefault={() => setDefaultRepoId(configuringRepo.repo.id)}
                      onChangeBaseRef={(branch) => updateRepoBranch(configuringRepo.repo.id, branch)}
                    />
                    <div className="flex items-center justify-between border-t border-border pt-4">
                      <Button
                        type="button"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        onClick={() => removeRepository(configuringRepo.repo.id)}
                      >
                        Remove repository
                      </Button>
                      <Button type="button" onClick={() => setDrillView("main")}>
                        Done
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <form
              className="flex min-h-0 flex-col overflow-hidden"
              onSubmit={(event) => {
                event.preventDefault();
                if (canSubmit) setCreated(true);
              }}
            >
              {/* Dialog header */}
              <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-5">
                <DialogTitle className="text-lg font-semibold">New project</DialogTitle>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close new project"
                  onClick={() => setOpen(false)}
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
                  <div
                    className={cn(
                      "flex items-center gap-2.5 rounded-md border border-input bg-transparent px-2.5 transition-(--tp-color-box-shadow)",
                      "focus-within:border-ring focus-within:ring-(length:--rad-3)",
                      uiStyle("focus-within:ring-ring/50", "focus-within:ring-ring/25"),
                    )}
                  >
                    <ProjectIconColorPicker
                      icon={icon}
                      color={color}
                      onSelectIcon={setIcon}
                      onSelectColor={setColor}
                      defaultOpen={initialSubsurface === "icon-picker"}
                    />
                    <input
                      ref={nameInputRef}
                      id="new-project-name"
                      type="text"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder="API performance"
                      required
                      className="h-10 w-full min-w-0 border-0 bg-transparent text-base outline-none placeholder:text-muted-foreground md:text-sm"
                    />
                  </div>
                </div>

                {/* 2. What do you want to work on? (optional) */}
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="new-project-goal" className="flex items-baseline gap-1.5 text-sm font-medium text-foreground">
                    <span>What do you want to work on?</span>
                    <span className="text-xs font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <Textarea
                    id="new-project-goal"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="Bring p95 latency under 200 ms across the whole API"
                    rows={3}
                    className="min-h-20 resize-y"
                  />
                </div>

                {/* 3. Context (optional) */}
                <section
                  aria-label="Project context"
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDraggingFiles(true);
                  }}
                  onDragLeave={() => setDraggingFiles(false)}
                  onDrop={handleDrop}
                  className={cn(
                    "flex flex-col rounded-lg border border-border bg-card/50 transition-colors",
                    draggingFiles && "border-ring bg-selected/40",
                  )}
                >
                  {/* Context header with + menu */}
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-sm font-medium text-foreground">Context</span>
                      <span className="text-xs text-muted-foreground">(optional)</span>
                    </div>

                    <div className="flex items-center gap-1">
                      {variation === "compact" && (
                        <div className="hidden items-center gap-1 sm:flex">
                          <Button type="button" variant="ghost" size="xs" onClick={openRepoPicker}>
                            <GitBranch className="size-3.5 text-muted-foreground" />
                            Repo
                          </Button>
                          <Button type="button" variant="ghost" size="xs" onClick={openChatsPicker}>
                            <MessageCircle className="size-3.5 text-muted-foreground" />
                            Chats
                          </Button>
                          <Button type="button" variant="ghost" size="xs" onClick={openFileUpload}>
                            <Upload className="size-3.5 text-muted-foreground" />
                            Files
                          </Button>
                          <Button type="button" variant="ghost" size="xs" onClick={openArtifactsPicker}>
                            <Layers className="size-3.5 text-muted-foreground" />
                            Artifact
                          </Button>
                        </div>
                      )}

                      <DropdownMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Add context"
                            title="Add context"
                          >
                            <Plus className="size-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                          <DropdownMenuItem onSelect={openRepoPicker}>
                            <GitBranch className="size-4" />
                            Add repository
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={openChatsPicker}>
                            <MessageCircle className="size-4" />
                            Add chats
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={openFileUpload}>
                            <FileIcon className="size-4" />
                            Upload files
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={openFolderUpload}>
                            <FolderUp className="size-4" />
                            Upload folder
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={openArtifactsPicker}>
                            <Layers className="size-4" />
                            Add artifact
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>

                  {/* Environment row inside Context */}
                  <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2.5">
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
                          The environment where this project’s files and workspaces live. This storage choice stays with the project.
                        </TooltipContent>
                      </Tooltip>
                    </div>

                    <div className="w-44 shrink-0">
                      <SearchableSelect
                        value={environmentId}
                        groups={environmentGroups}
                        onValueChange={(next) => {
                          setEnvironmentId(next);
                          setGitGrantId("");
                        }}
                        placeholder="Select environment"
                        searchPlaceholder="Search environments…"
                        triggerAriaLabel="Project environment"
                        align="end"
                        contentWidth="auto"
                        triggerClassName="h-8 text-xs"
                        renderOption={(option) => (
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-sm font-medium">{option.label}</span>
                            <span className="line-clamp-2 text-xs text-muted-foreground">
                              {option.env.description}
                            </span>
                          </span>
                        )}
                      />
                    </div>
                  </div>

                  {/* Popover anchor for repository search (Variation A & C) */}
                  {variation !== "drilldown" && (
                    <Popover open={repoPopoverOpen} onOpenChange={setRepoPopoverOpen}>
                      <PopoverAnchor asChild>
                        <div className="h-0 w-full" aria-hidden="true" />
                      </PopoverAnchor>
                      <PopoverContent
                        align="center"
                        side="bottom"
                        sideOffset={4}
                        className="w-(--radix-popover-trigger-width) min-w-72 p-0"
                        onPointerDownOutside={preventDismissFromProposalBar}
                        onInteractOutside={preventDismissFromProposalBar}
                      >
                        <RepositorySearchList
                          available={PROPOSAL_REPOSITORIES}
                          selectedIds={selectedRepoIds}
                          state={repoState}
                          onToggleRepo={toggleRepository}
                          onConnectGitHub={() => {
                            setRepoPopoverOpen(false);
                            setConnectingGitHub(true);
                          }}
                          onRefresh={triggerRefreshRepos}
                          refreshing={refreshingRepos}
                          onRetry={() => setRepoState("ready")}
                          onDone={() => setRepoPopoverOpen(false)}
                        />
                      </PopoverContent>
                    </Popover>
                  )}

                  {/* Added Context items */}
                  {hasContextItems && (
                    <div className="divide-y divide-border/70 border-t border-border/70">
                      {/* Repositories */}
                      {repos.map((entry) => {
                        const isDefault = effectiveDefaultRepoId === entry.repo.id;
                        if (variation === "compact") {
                          return (
                            <div
                              key={entry.repo.id}
                              className="flex flex-col gap-2 px-3.5 py-2.5"
                            >
                              <div className="flex items-center gap-2">
                                <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                                  {entry.repo.fullName}
                                </span>
                                {entry.repo.private && (
                                  <LockKeyhole className="size-3 shrink-0 text-muted-foreground" aria-label="Private repository" />
                                )}
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={`Remove ${entry.repo.fullName}`}
                                  onClick={() => removeRepository(entry.repo.id)}
                                >
                                  <X className="size-3.5" />
                                </Button>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 pl-6">
                                <div className="w-28">
                                  <SearchableSelect
                                    value={entry.baseRef}
                                    groups={[
                                      {
                                        id: "branches",
                                        label: "Base branch",
                                        options: entry.repo.branches.map((branch) => ({
                                          key: branch,
                                          value: branch,
                                          label: branch,
                                        })),
                                      },
                                    ]}
                                    onValueChange={(branch) => updateRepoBranch(entry.repo.id, branch)}
                                    placeholder="Branch"
                                    searchPlaceholder="Search branches…"
                                    triggerAriaLabel={`Base branch for ${entry.repo.fullName}`}
                                    align="start"
                                    contentWidth="auto"
                                    triggerClassName="h-7 px-2 font-mono text-xs"
                                  />
                                </div>
                                {entry.repo.connections[0] && (
                                  <span className="truncate text-xs text-muted-foreground">
                                    {entry.repo.connections[0]}
                                  </span>
                                )}
                                {repos.length > 1 && !isDefault && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    className="ml-auto"
                                    onClick={() => setDefaultRepoId(entry.repo.id)}
                                  >
                                    Make default
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        }
                        return (
                          <div
                            key={entry.repo.id}
                            className="flex items-center gap-2.5 px-3.5 py-2.5"
                          >
                            <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-foreground">
                                {entry.repo.fullName}
                              </span>
                              {entry.repo.private && (
                                <LockKeyhole className="size-3 shrink-0 text-muted-foreground" aria-label="Private repository" />
                              )}
                            </div>

                            {variation === "drilldown" ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Configure ${entry.repo.fullName}`}
                                title="Configure repository"
                                onClick={() => {
                                  setConfiguringRepoId(entry.repo.id);
                                  setDrillView("repo-config");
                                }}
                              >
                                <Settings2 className="size-3.5" />
                              </Button>
                            ) : (
                              <Popover
                                open={openRepoConfigPopoverId === entry.repo.id}
                                onOpenChange={(next) => setOpenRepoConfigPopoverId(next ? entry.repo.id : null)}
                              >
                                <PopoverTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label={`Configure ${entry.repo.fullName}`}
                                    title="Configure repository"
                                  >
                                    <Settings2 className="size-3.5" />
                                  </Button>
                                </PopoverTrigger>
                                <PopoverContent align="end" className="w-72 p-3.5">
                                  <RepoConfigFields
                                    entry={entry}
                                    isDefault={isDefault}
                                    canSetDefault={repos.length > 1}
                                    onSetDefault={() => setDefaultRepoId(entry.repo.id)}
                                    onChangeBaseRef={(branch) => updateRepoBranch(entry.repo.id, branch)}
                                  />
                                </PopoverContent>
                              </Popover>
                            )}

                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`Remove ${entry.repo.fullName}`}
                              onClick={() => removeRepository(entry.repo.id)}
                            >
                              <X className="size-3.5" />
                            </Button>
                          </div>
                        );
                      })}

                      {/* Private repo GitHub consent row (Paperclip requirement) */}
                      {needsGitConsent && (
                        <div className="px-3.5 py-3">
                          <GitAuthorizationRow
                            options={PROPOSAL_GIT_AUTH_OPTIONS}
                            privateRepoIds={privateRepoIds}
                            value={gitGrantId}
                            onChange={setGitGrantId}
                            onConnect={() => setConnectingGitHub(true)}
                          />
                        </div>
                      )}

                      {/* Uploaded files & folders */}
                      {uploads.map((item) => (
                        <div key={item.id} className="flex items-center gap-2.5 px-3.5 py-2.5">
                          {item.kind === "folder" ? (
                            <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          ) : (
                            <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                            {item.name}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Remove ${item.name}`}
                            onClick={() => setUploads((prev) => prev.filter((u) => u.id !== item.id))}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      ))}

                      {/* Linked chats & tasks */}
                      {selectedChats.map((chat) => (
                        <div key={chat.id} className="flex items-center gap-2.5 px-3.5 py-2.5">
                          <ChatKindIcon kind={chat.kind} className="size-4 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                            {chat.title}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Remove ${chat.title}`}
                            onClick={() => setChatIds((prev) => prev.filter((id) => id !== chat.id))}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      ))}

                      {/* Linked artifacts */}
                      {selectedArtifacts.map((artifact) => (
                        <div key={artifact.id} className="flex items-center gap-2.5 px-3.5 py-2.5">
                          <ArtifactKindIcon kind={artifact.kind} className="size-4 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                            {artifact.title}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Remove ${artifact.title}`}
                            onClick={() => setArtifactIds((prev) => prev.filter((id) => id !== artifact.id))}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Deterministic Suggested recent repositories */}
                  {repoState === "ready" && suggestedRepos.length > 0 && (
                    <div className="border-t border-border/70 px-3.5 pb-3 pt-2.5">
                      <p className="mb-1.5 text-xs font-medium text-muted-foreground">Suggested</p>
                      {variation === "compact" ? (
                        <div className="flex flex-wrap gap-1.5">
                          {suggestedRepos.map((repo) => (
                            <button
                              key={repo.id}
                              type="button"
                              onClick={() => addRepository(repo)}
                              className={cn(
                                "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground transition-colors",
                                uiStyle("hover:bg-accent hover:text-foreground", "hover:bg-muted hover:text-foreground"),
                              )}
                            >
                              <Plus className="size-3 shrink-0" aria-hidden="true" />
                              <span className="truncate">{repo.fullName}</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="divide-y divide-border/60">
                          {suggestedRepos.map((repo) => (
                            <button
                              key={repo.id}
                              type="button"
                              onClick={() => addRepository(repo)}
                              className={cn(
                                "flex w-full cursor-pointer items-center gap-2.5 py-2 text-left text-sm text-muted-foreground transition-colors",
                                "hover:text-foreground focus-visible:text-foreground focus-visible:outline-none",
                              )}
                            >
                              <Plus className="size-4 shrink-0" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
                              {repo.private && (
                                <LockKeyhole className="size-3 shrink-0 opacity-70" aria-label="Private repository" />
                              )}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {repoState === "disconnected" && repos.length === 0 && (
                    <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2.5">
                      <span className="text-xs text-muted-foreground">
                        Connect GitHub to add repositories to this project.
                      </span>
                      <Button type="button" variant="outline" size="xs" onClick={() => setConnectingGitHub(true)}>
                        Connect GitHub
                      </Button>
                    </div>
                  )}
                </section>
              </div>

              {/* Paperclip canonical dialog footer: Cancel left, Primary right */}
              <div className="flex shrink-0 items-center justify-between gap-2 px-5 py-5">
                <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!canSubmit}>
                  Create project
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Stacked Add Chats Dialog (Variation A & C) */}
      <Dialog open={chatsDialogOpen} onOpenChange={setChatsDialogOpen}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className={cn(
            "flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-lg",
            showVariationBar && "mt-6",
          )}
          onPointerDownOutside={preventDismissFromProposalBar}
          onInteractOutside={preventDismissFromProposalBar}
        >
          <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-5">
            <DialogTitle className="text-lg font-semibold">Add chats</DialogTitle>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close add chats"
              onClick={() => setChatsDialogOpen(false)}
            >
              <X className="size-4" />
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pb-5">
            <ChatsPickerBody
              chats={PROPOSAL_CHATS}
              initialSelectedIds={chatIds}
              onCancel={() => setChatsDialogOpen(false)}
              onConfirm={(nextIds) => {
                setChatIds(nextIds);
                setChatsDialogOpen(false);
              }}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* Stacked Add Artifact Dialog (Variation A & C) */}
      <Dialog open={artifactsDialogOpen} onOpenChange={setArtifactsDialogOpen}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className={cn(
            "flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-lg",
            showVariationBar && "mt-6",
          )}
          onPointerDownOutside={preventDismissFromProposalBar}
          onInteractOutside={preventDismissFromProposalBar}
        >
          <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-5">
            <DialogTitle className="text-lg font-semibold">Add an artifact</DialogTitle>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close add artifact"
              onClick={() => setArtifactsDialogOpen(false)}
            >
              <X className="size-4" />
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pb-5">
            <ArtifactsPickerBody
              artifacts={artifactsCatalog}
              initialSelectedIds={artifactIds}
              onCancel={() => setArtifactsDialogOpen(false)}
              onConfirm={(nextIds) => {
                setArtifactIds(nextIds);
                setArtifactsDialogOpen(false);
              }}
              onAddLink={handleAddArtifactLink}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
