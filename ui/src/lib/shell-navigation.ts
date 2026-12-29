import {
  PROJECT_SETTINGS_ROUTE_SEGMENTS,
  isProjectPluginTab,
} from "@/pages/project-detail/project-settings-navigation";

export type ContextualSidebarSurface =
  | "settings"
  | "apps"
  | "agent"
  | "project-settings"
  | "skills"
  | `plugin:${string}`;

export interface ShellRouteClassification {
  companySegments: string[];
  isTaskDetail: boolean;
  builtInContextualSurface: Exclude<ContextualSidebarSurface, `plugin:${string}`> | null;
}

const CONTEXTUAL_ORIGIN_KEY_PREFIX = "paperclip.contextualSidebar.origin";

export function getCompanyPathSegments(pathname: string, companyPrefix: string | undefined): string[] {
  if (!companyPrefix) return [];
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2) return [];
  if (segments[0]?.toUpperCase() !== companyPrefix.toUpperCase()) return [];
  return segments.slice(1);
}

/**
 * Matches the primary project landing routes (`/projects/:projectId` and
 * `/projects/:projectId/issues`) that become a project-scoped agent chat when
 * the experimental Project-based chats toggle is enabled.
 */
export function hasProjectChatParam(search: string): boolean {
  return Boolean(new URLSearchParams(search).get("chat"));
}

export function isProjectChatShellRoute(companySegments: readonly string[], search = ""): boolean {
  const root = companySegments[0]?.toLowerCase();
  const projectRef = companySegments[1];
  if (root !== "projects" || !projectRef) return false;
  if (companySegments.length === 2) {
    return !isProjectPluginTab(new URLSearchParams(search).get("tab"));
  }
  return companySegments.length === 3 && companySegments[2]?.toLowerCase() === "issues";
}

export function classifyShellRoute(
  pathname: string,
  companyPrefix: string | undefined,
  search = "",
): ShellRouteClassification {
  const companySegments = getCompanyPathSegments(pathname, companyPrefix);
  const root = companySegments[0]?.toLowerCase();
  const isCompanySettings = root === "company" && ["settings", "export", "import"].includes(
    companySegments[1]?.toLowerCase() ?? "",
  );
  const agentSegment = companySegments[1]?.toLowerCase();
  const isAgentDetail = root === "agents"
    && Boolean(agentSegment)
    && agentSegment !== "new"
    && !["all", "active", "paused", "error", "builtin"].includes(agentSegment ?? "");
  const projectRef = companySegments[1];
  const projectSection = companySegments[2]?.toLowerCase();
  const isProjectPluginTabRoute =
    root === "projects" &&
    Boolean(projectRef) &&
    companySegments.length === 2 &&
    isProjectPluginTab(new URLSearchParams(search).get("tab"));
  const isProjectSettings =
    isProjectPluginTabRoute ||
    (root === "projects" &&
      Boolean(projectRef) &&
      companySegments.length === 3 &&
      Boolean(projectSection) &&
      PROJECT_SETTINGS_ROUTE_SEGMENTS.has(projectSection));
  const isSkillsSurface = root === "skills";

  return {
    companySegments,
    isTaskDetail: (root === "issues" || root === "chats") && companySegments.length >= 2,
    builtInContextualSurface: isCompanySettings
      ? "settings"
      : root === "apps" || root === "tools"
        ? "apps"
        : isAgentDetail
          ? "agent"
          : isProjectSettings
            ? "project-settings"
            : isSkillsSurface
              ? "skills"
              : null,
  };
}

function contextualOriginStorageKey(surface: ContextualSidebarSurface, companyPrefix: string) {
  return `${CONTEXTUAL_ORIGIN_KEY_PREFIX}:${companyPrefix.toUpperCase()}:${surface}`;
}

function isCompanyPath(pathname: string, companyPrefix: string) {
  const first = pathname.split("/").filter(Boolean)[0];
  return first?.toUpperCase() === companyPrefix.toUpperCase();
}

export function rememberContextualSidebarOrigin({
  surface,
  companyPrefix,
  previousPathname,
}: {
  surface: ContextualSidebarSurface;
  companyPrefix: string;
  previousPathname: string;
}) {
  if (typeof window === "undefined" || !isCompanyPath(previousPathname, companyPrefix)) return;

  try {
    window.sessionStorage.setItem(
      contextualOriginStorageKey(surface, companyPrefix),
      previousPathname,
    );
  } catch {
    // Navigation still has a deterministic fallback when storage is unavailable.
  }
}

export function readContextualSidebarOrigin({
  surface,
  companyPrefix,
  fallbackTo,
}: {
  surface: ContextualSidebarSurface;
  companyPrefix: string | null | undefined;
  fallbackTo: string;
}) {
  if (typeof window === "undefined" || !companyPrefix) return fallbackTo;

  try {
    const stored = window.sessionStorage.getItem(contextualOriginStorageKey(surface, companyPrefix));
    return stored && isCompanyPath(stored, companyPrefix) ? stored : fallbackTo;
  } catch {
    return fallbackTo;
  }
}
