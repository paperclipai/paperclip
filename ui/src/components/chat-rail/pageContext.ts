import { useQuery } from "@tanstack/react-query";
import { agentsApi } from "@/api/agents";
import { goalsApi } from "@/api/goals";
import { issuesApi } from "@/api/issues";
import { projectsApi } from "@/api/projects";
import { routinesApi } from "@/api/routines";
import { wikiApi } from "@/api/wiki";
import { AGENT_FILTER_TABS } from "@/lib/agent-filter-tabs";
import { useLocation } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";

interface PageContext {
  kind: "Issue" | "Project" | "Goal" | "Routine" | "Wiki page" | "Agent";
  id: string;
  title: string;
}

const issueViews = new Set(["all", "active", "backlog", "done", "recent"]);
const agentViews = new Set<string>([...AGENT_FILTER_TABS, "new"]);

function pageReference(pathname: string) {
  const [, , section, segment] = pathname.split("/");
  let ref: string | undefined;
  try { ref = segment && decodeURIComponent(segment); }
  catch { return null; }
  if (section === "wiki") return { section, ref };
  if (!ref) return null;
  switch (section) {
    case "issues": return issueViews.has(ref) ? null : { section, ref };
    case "agents": return agentViews.has(ref) ? null : { section, ref };
    case "projects":
    case "goals":
    case "routines":
    case "sessions": return { section, ref };
    default: return null;
  }
}

export function useChatRailPageContext(companyId: string, userId: string | null) {
  const { pathname } = useLocation();
  const reference = pageReference(pathname);
  const { section, ref } = reference ?? {};
  const lookup = (() => {
    if (section === "wiki") return {
      key: ["wiki", companyId, "rail", userId, ref] as const,
      read: async (): Promise<PageContext | null> => {
        const pages = ref ? null : await wikiApi.list(companyId);
        const slug = ref ?? pages?.find(page => page.section === "company")?.slug ?? pages?.[0]?.slug;
        if (!slug) return null;
        const page = await wikiApi.get(companyId, slug);
        return page.companyId === companyId ? { kind: "Wiki page", id: page.id, title: page.title ?? page.slug } : null;
      },
    };
    if (!ref) return null;
    const scoped = <T extends { id: string; companyId: string }>(
      key: readonly unknown[], kind: PageContext["kind"], read: () => Promise<T>, title: (entity: T) => string,
    ) => ({
      key,
      read: async (): Promise<PageContext | null> => {
        const entity = await read();
        return entity.companyId === companyId ? { kind, id: entity.id, title: title(entity) } : null;
      },
    });
    switch (section) {
      case "issues":
      case "sessions":
        return scoped([...queryKeys.issues.detail(ref), "rail", companyId, userId], "Issue", () => issuesApi.getCore(ref), issue => issue.title);
      case "projects":
        return scoped([...queryKeys.projects.detail(ref), "rail", companyId, userId], "Project", () => projectsApi.get(ref, companyId), project => project.name);
      case "goals":
        return scoped([...queryKeys.goals.detail(ref), "rail", companyId, userId], "Goal", () => goalsApi.get(ref), goal => goal.title);
      case "routines":
        return scoped([...queryKeys.routines.detail(ref), "rail", companyId, userId], "Routine", () => routinesApi.get(ref), routine => routine.title);
      case "agents":
        return scoped([...queryKeys.agents.detail(ref), "rail", companyId, userId], "Agent", () => agentsApi.get(ref, companyId), agent => agent.name);
      default:
        return null;
    }
  })();
  const query = useQuery({
    queryKey: lookup?.key ?? ["chat-rail-no-page"],
    queryFn: () => lookup?.read() ?? Promise.resolve(null),
    enabled: !!lookup,
  });
  return { page: query.data, loading: !!lookup && query.isPending, error: query.error, retry: query.refetch };
}

export function contextualChatMessage(body: string, page: PageContext | null | undefined) {
  if (!page) return body;
  const title = page.title.replace(/\s+/g, " ").trim();
  return `Page context: ${page.kind} ${title} (ID: ${page.id})\n\n${body}`;
}
