import { PROJECT_COLORS, type ProjectIconName, type ProjectRepository } from "@paperclipai/shared";

export interface ProposalEnvironmentOption {
  id: string;
  name: string;
  groupLabel: string;
  description: string;
  requiresGitAuthorization: boolean;
  storageLabel: string;
}

export interface ProposalRepository extends ProjectRepository {
  defaultBranch: string;
  branches: string[];
  recentOrder?: number;
}

export interface SelectedProposalRepository {
  repo: ProposalRepository;
  baseRef: string;
}

export interface ProposalGitAuthorizationOption {
  grantId: string;
  login: string;
  connectionName: string;
  repositoryIds: string[];
}

export interface ProposalChatItem {
  id: string;
  title: string;
  kind: "chat" | "task";
  identifier?: string;
  agentName: string;
  updatedLabel: string;
}

export interface ProposalArtifactItem {
  id: string;
  title: string;
  kind: "doc" | "sheet" | "html" | "code" | "image";
  kindLabel: string;
  updatedLabel: string;
  url?: string;
}

export interface UploadedContextItem {
  id: string;
  kind: "file" | "folder";
  name: string;
  detail: string;
  fileCount: number;
}

export const PROPOSAL_ENVIRONMENTS: ProposalEnvironmentOption[] = [
  {
    id: "env-cloud-default",
    name: "Default",
    groupLabel: "Cloud environments",
    description: "Managed cloud sandbox (US-East) with shared project files and isolated task checkouts.",
    requiresGitAuthorization: true,
    storageLabel: "Cloud workspace storage",
  },
  {
    id: "env-cloud-eu",
    name: "Cloud · EU-West",
    groupLabel: "Cloud environments",
    description: "Managed EU cloud sandbox for regional data residency.",
    requiresGitAuthorization: true,
    storageLabel: "EU cloud workspace storage",
  },
  {
    id: "env-cloud-gpu",
    name: "Cloud · High-memory",
    groupLabel: "Cloud environments",
    description: "Large managed runner for heavy builds, Playwright, and Rust compilation.",
    requiresGitAuthorization: true,
    storageLabel: "High-memory cloud storage",
  },
  {
    id: "env-local-mac",
    name: "Local runner · MacBook Pro",
    groupLabel: "Connected runners",
    description: "Runs on your connected local machine using local credentials.",
    requiresGitAuthorization: false,
    storageLabel: "Local runner storage",
  },
];

export const PROPOSAL_REPOSITORIES: ProposalRepository[] = [
  {
    id: "1001",
    fullName: "paperclipai/paperclip",
    url: "https://github.com/paperclipai/paperclip",
    private: false,
    connections: ["Company GitHub · paperclipai", "Your GitHub · dotta"],
    defaultBranch: "master",
    branches: ["master", "staging", "release/2026.12", "feat/new-project"],
    recentOrder: 1,
  },
  {
    id: "1002",
    fullName: "paperclipai/paperclip-cloud",
    url: "https://github.com/paperclipai/paperclip-cloud",
    private: true,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "staging", "production"],
    recentOrder: 2,
  },
  {
    id: "1003",
    fullName: "paperclipai/paperclip-website",
    url: "https://github.com/paperclipai/paperclip-website",
    private: false,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "preview"],
    recentOrder: 3,
  },
  {
    id: "1004",
    fullName: "paperclipai/paperclip-docs",
    url: "https://github.com/paperclipai/paperclip-docs",
    private: false,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "next"],
  },
  {
    id: "1005",
    fullName: "paperclipai/private-agent-plugins",
    url: "https://github.com/paperclipai/private-agent-plugins",
    private: true,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "canary"],
  },
  {
    id: "1006",
    fullName: "paperclipai/paperclip-desktop",
    url: "https://github.com/paperclipai/paperclip-desktop",
    private: true,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "beta"],
  },
  {
    id: "1007",
    fullName: "paperclipai/agent-plugins",
    url: "https://github.com/paperclipai/agent-plugins",
    private: false,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main"],
  },
  {
    id: "1008",
    fullName: "paperclipai/telemetry-backend",
    url: "https://github.com/paperclipai/telemetry-backend",
    private: true,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "staging"],
  },
  {
    id: "1009",
    fullName: "dotta/experiments",
    url: "https://github.com/dotta/experiments",
    private: true,
    connections: ["Your GitHub · dotta"],
    defaultBranch: "main",
    branches: ["main", "sandbox"],
  },
  {
    id: "1010",
    fullName: "paperclipai/design-tokens",
    url: "https://github.com/paperclipai/design-tokens",
    private: false,
    connections: ["Company GitHub · paperclipai"],
    defaultBranch: "main",
    branches: ["main", "v2"],
  },
];

export const SUGGESTED_REPOSITORIES: ProposalRepository[] = [...PROPOSAL_REPOSITORIES]
  .filter((repo) => repo.recentOrder !== undefined)
  .sort((a, b) => (a.recentOrder ?? 99) - (b.recentOrder ?? 99));

export const PROPOSAL_GIT_AUTH_OPTIONS: ProposalGitAuthorizationOption[] = [
  {
    grantId: "grant-org-paperclip",
    login: "paperclip-bot",
    connectionName: "Company GitHub · paperclipai",
    repositoryIds: ["1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "1010"],
  },
  {
    grantId: "grant-user-dotta",
    login: "dotta",
    connectionName: "Your GitHub · dotta",
    repositoryIds: ["1001", "1002", "1005", "1006", "1008", "1009"],
  },
];

export const PROPOSAL_CHATS: ProposalChatItem[] = [
  {
    id: "chat-1",
    title: "API latency audit & p95 profiling notes",
    kind: "chat",
    agentName: "Chief",
    updatedLabel: "2 hours ago",
  },
  {
    id: "chat-2",
    title: "Isolate local native agents from each other",
    kind: "task",
    identifier: "PAP-14910",
    agentName: "Codex",
    updatedLabel: "1 day ago",
  },
  {
    id: "chat-3",
    title: "Chat tests passing & CI flake investigation",
    kind: "task",
    identifier: "PAP-14988",
    agentName: "Antigravity",
    updatedLabel: "2 days ago",
  },
  {
    id: "chat-4",
    title: "Greptile review model for Paperclip",
    kind: "task",
    identifier: "PAP-14820",
    agentName: "Claude",
    updatedLabel: "4 days ago",
  },
  {
    id: "chat-5",
    title: "Weekly: Paperclip AI-answer visibility and rankings",
    kind: "task",
    identifier: "PAP-14790",
    agentName: "Researcher",
    updatedLabel: "4 days ago",
  },
  {
    id: "chat-6",
    title: "Zero-downtime staging deploy checklist",
    kind: "chat",
    agentName: "DevOps",
    updatedLabel: "5 days ago",
  },
  {
    id: "chat-7",
    title: "New project creation UX brainstorming",
    kind: "chat",
    agentName: "Designer",
    updatedLabel: "6 days ago",
  },
  {
    id: "chat-8",
    title: "Postgres connection pooler metrics review",
    kind: "task",
    identifier: "PAP-14612",
    agentName: "Codex",
    updatedLabel: "1 week ago",
  },
];

export const PROPOSAL_ARTIFACTS: ProposalArtifactItem[] = [
  {
    id: "art-1",
    title: "Cloud vulnerability management: PR triage and scan policy",
    kind: "doc",
    kindLabel: "Docs",
    updatedLabel: "Today",
  },
  {
    id: "art-2",
    title: "API p95 latency benchmark dashboard",
    kind: "html",
    kindLabel: "HTML",
    updatedLabel: "Yesterday",
  },
  {
    id: "art-3",
    title: "Paperclip pricing model v4",
    kind: "sheet",
    kindLabel: "Sheets",
    updatedLabel: "2 days ago",
  },
  {
    id: "art-4",
    title: "SEO landing page topics",
    kind: "sheet",
    kindLabel: "Sheets",
    updatedLabel: "3 days ago",
  },
  {
    id: "art-5",
    title: "Devin + Dotta Meeting Notes - Dec 22, 2026",
    kind: "doc",
    kindLabel: "Docs",
    updatedLabel: "4 days ago",
  },
  {
    id: "art-6",
    title: "Beta Notice Walkthrough",
    kind: "html",
    kindLabel: "HTML",
    updatedLabel: "5 days ago",
  },
  {
    id: "art-7",
    title: "Workspace migration schema diff",
    kind: "code",
    kindLabel: "Code",
    updatedLabel: "6 days ago",
  },
  {
    id: "art-8",
    title: "New Project architecture diagram",
    kind: "image",
    kindLabel: "Image",
    updatedLabel: "1 week ago",
  },
];

export const SAMPLE_UPLOADED_FILE: UploadedContextItem = {
  id: "upload-sample-file-1",
  kind: "file",
  name: "api-slo-targets.md",
  detail: "18 KB",
  fileCount: 1,
};

export const SAMPLE_UPLOADED_FOLDER: UploadedContextItem = {
  id: "upload-sample-folder-1",
  kind: "folder",
  name: "benchmarks/",
  detail: "12 files · 420 KB",
  fileCount: 12,
};

export interface PopulatedPreset {
  name: string;
  icon: ProjectIconName | null;
  color: string | null;
  description: string;
  environmentId: string;
  repoIds: string[];
  chatIds: string[];
  artifactIds: string[];
  uploads: UploadedContextItem[];
}

export const POPULATED_PRESET: PopulatedPreset = {
  name: "API performance",
  icon: "zap",
  color: PROJECT_COLORS[2],
  description: "Bring p95 latency under 200 ms across the whole API without regressing cold starts.",
  environmentId: "env-cloud-default",
  repoIds: ["1001", "1002"],
  chatIds: ["chat-1", "chat-3"],
  artifactIds: ["art-2"],
  uploads: [SAMPLE_UPLOADED_FILE],
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
