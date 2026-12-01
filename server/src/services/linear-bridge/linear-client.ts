import type { Db } from "@paperclipai/db";
import { externalInboxSources } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { linearFetch, readLinearKey, type LinearFetch, type LinearKeyReader } from "../external-inbox/linear.js";
import type { LinearWorkflowState } from "./mapping.js";

/**
 * The only Linear calls the project bridge makes. Reads are paged queries;
 * writes are exactly three mutations: issueCreate (in the linked team and
 * project), issueUpdate (title, description and state only) and
 * commentCreate. There is no delete, archive, project move or assignment
 * here, by design: anything not listed can't happen.
 *
 * Transport and key are the server's existing Linear access: the external
 * inbox's `linearFetch` and `readLinearKey` (PAPERCLIP_LINEAR_API_KEY, the
 * Keychain item for the company's connected Linear account, then the
 * feedback key), with PAPERCLIP_FEEDBACK_LINEAR_API_KEY as a last resort.
 */

export interface LinearBridgeComment {
  id: string;
  body: string;
  createdAt: string;
  authorName: string | null;
}

export interface LinearBridgeIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority: number | null;
  updatedAt: string;
  createdAt: string;
  archivedAt: string | null;
  state: { id: string; name: string; type: string } | null;
  labels: string[];
  comments: LinearBridgeComment[];
}

export interface LinearBridgeProject {
  id: string;
  name: string;
  url: string | null;
  teams: Array<{ id: string; key: string; name: string }>;
}

export interface LinearIssueWriteResult {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description: string | null;
  priority?: number | null;
  updatedAt: string;
  state: { id: string; name: string; type: string } | null;
}

export interface LinearBridgeClient {
  getProject(ref: string): Promise<LinearBridgeProject | null>;
  listProjects(): Promise<LinearBridgeProject[]>;
  listProjectIssues(linearProjectId: string): Promise<LinearBridgeIssue[]>;
  listTeamStates(teamId: string): Promise<LinearWorkflowState[]>;
  createIssue(input: {
    teamId: string;
    projectId: string;
    title: string;
    description: string | null;
    priority: number;
    stateId: string | null;
  }): Promise<LinearIssueWriteResult>;
  updateIssue(id: string, input: { title?: string; description?: string; stateId?: string }): Promise<LinearIssueWriteResult>;
  createComment(issueId: string, body: string): Promise<{ id: string; createdAt: string }>;
}

const ISSUE_FIELDS = `id identifier title description url priority updatedAt createdAt archivedAt
  state { id name type }
  labels { nodes { name } }
  comments(first: 50) { nodes { id body createdAt user { name } botActor { name } } }`;

const WRITE_FIELDS = "id identifier url title description priority updatedAt state { id name type }";

export const LINEAR_BRIDGE_QUERIES = {
  project: `query BridgeProject($id: String!) {
  project(id: $id) { id name url teams { nodes { id key name } } }
}`,
  projects: `query BridgeProjects($after: String) {
  projects(first: 100, after: $after, orderBy: updatedAt) {
    pageInfo { hasNextPage endCursor }
    nodes { id name url teams { nodes { id key name } } }
  }
}`,
  issues: `query BridgeProjectIssues($projectId: ID!, $after: String) {
  issues(first: 50, after: $after, includeArchived: true, filter: { project: { id: { eq: $projectId } } }) {
    pageInfo { hasNextPage endCursor }
    nodes { ${ISSUE_FIELDS} }
  }
}`,
  states: `query BridgeTeamStates($teamId: String!) {
  team(id: $teamId) { states { nodes { id name type position } } }
}`,
  issueCreate: `mutation BridgeIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { ${WRITE_FIELDS} } }
}`,
  issueUpdate: `mutation BridgeIssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ${WRITE_FIELDS} } }
}`,
  commentCreate: `mutation BridgeCommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id createdAt } }
}`,
} as const;

const MAX_PAGES = 40;

type RawTeams = { nodes?: Array<{ id: string; key: string; name: string }> } | null | undefined;
type RawProject = { id: string; name: string; url?: string | null; teams?: RawTeams };
type RawIssue = {
  id: string; identifier: string; title: string; description?: string | null; url: string;
  priority?: number | null; updatedAt: string; createdAt: string; archivedAt?: string | null;
  state?: { id: string; name: string; type: string } | null;
  labels?: { nodes?: Array<{ name?: string | null }> } | null;
  comments?: { nodes?: Array<{ id: string; body: string; createdAt: string; user?: { name?: string | null } | null; botActor?: { name?: string | null } | null }> } | null;
};

function mapProject(raw: RawProject): LinearBridgeProject {
  return { id: raw.id, name: raw.name, url: raw.url ?? null, teams: raw.teams?.nodes ?? [] };
}

export function mapLinearBridgeIssue(raw: RawIssue): LinearBridgeIssue {
  return {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    description: raw.description ?? null,
    url: raw.url,
    priority: raw.priority ?? null,
    updatedAt: raw.updatedAt,
    createdAt: raw.createdAt,
    archivedAt: raw.archivedAt ?? null,
    state: raw.state ?? null,
    labels: (raw.labels?.nodes ?? []).flatMap((l) => (l.name ? [l.name] : [])),
    comments: (raw.comments?.nodes ?? []).map((c) => ({
      id: c.id,
      body: c.body,
      createdAt: c.createdAt,
      authorName: c.user?.name ?? c.botActor?.name ?? null,
    })),
  };
}

function mapWrite(raw: LinearIssueWriteResult & { description?: string | null }): LinearIssueWriteResult {
  return { ...raw, description: raw.description ?? null, state: raw.state ?? null };
}

export function createLinearBridgeClient(key: string, request: LinearFetch = linearFetch): LinearBridgeClient {
  const call = <T>(query: string, variables: Record<string, unknown>) => request({ query, variables }, key) as Promise<T>;

  return {
    async getProject(ref) {
      const data = await call<{ project?: RawProject | null }>(LINEAR_BRIDGE_QUERIES.project, { id: ref });
      return data.project ? mapProject(data.project) : null;
    },

    async listProjects() {
      const out: LinearBridgeProject[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data: { projects?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: RawProject[] } } =
          await call(LINEAR_BRIDGE_QUERIES.projects, { after });
        out.push(...(data.projects?.nodes ?? []).map(mapProject));
        if (!data.projects?.pageInfo?.hasNextPage || !data.projects.pageInfo.endCursor) break;
        after = data.projects.pageInfo.endCursor;
      }
      return out;
    },

    async listProjectIssues(linearProjectId) {
      const out: LinearBridgeIssue[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data: { issues?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: RawIssue[] } } =
          await call(LINEAR_BRIDGE_QUERIES.issues, { projectId: linearProjectId, after });
        out.push(...(data.issues?.nodes ?? []).map(mapLinearBridgeIssue));
        if (!data.issues?.pageInfo?.hasNextPage || !data.issues.pageInfo.endCursor) break;
        after = data.issues.pageInfo.endCursor;
      }
      return out;
    },

    async listTeamStates(teamId) {
      const data = await call<{ team?: { states?: { nodes?: LinearWorkflowState[] } } | null }>(LINEAR_BRIDGE_QUERIES.states, { teamId });
      return data.team?.states?.nodes ?? [];
    },

    async createIssue(input) {
      const payload: Record<string, unknown> = {
        teamId: input.teamId,
        projectId: input.projectId,
        title: input.title,
        priority: input.priority,
      };
      if (input.description) payload.description = input.description;
      if (input.stateId) payload.stateId = input.stateId;
      const data = await call<{ issueCreate?: { success?: boolean; issue?: LinearIssueWriteResult | null } }>(
        LINEAR_BRIDGE_QUERIES.issueCreate, { input: payload });
      if (!data.issueCreate?.success || !data.issueCreate.issue) throw new Error("Linear didn't create the issue");
      return mapWrite(data.issueCreate.issue);
    },

    async updateIssue(id, input) {
      // Only these three fields ever reach Linear: never project, team, assignee or archive state.
      const payload: Record<string, unknown> = {};
      if (input.title !== undefined) payload.title = input.title;
      if (input.description !== undefined) payload.description = input.description;
      if (input.stateId !== undefined) payload.stateId = input.stateId;
      const data = await call<{ issueUpdate?: { success?: boolean; issue?: LinearIssueWriteResult | null } }>(
        LINEAR_BRIDGE_QUERIES.issueUpdate, { id, input: payload });
      if (!data.issueUpdate?.success || !data.issueUpdate.issue) throw new Error("Linear didn't update the issue");
      return mapWrite(data.issueUpdate.issue);
    },

    async createComment(issueId, body) {
      const data = await call<{ commentCreate?: { success?: boolean; comment?: { id: string; createdAt: string } | null } }>(
        LINEAR_BRIDGE_QUERIES.commentCreate, { input: { issueId, body } });
      if (!data.commentCreate?.success || !data.commentCreate.comment) throw new Error("Linear didn't add the comment");
      return data.commentCreate.comment;
    },
  };
}

/**
 * The Linear key for a company's bridge, read at call time and never logged:
 * the company's connected Linear inbox account (env or Keychain, falling back
 * to the feedback key), then PAPERCLIP_FEEDBACK_LINEAR_API_KEY.
 */
export async function resolveLinearBridgeKey(
  db: Db,
  companyId: string,
  readKey: LinearKeyReader = readLinearKey,
): Promise<string | null> {
  const [source] = await db
    .select({ account: externalInboxSources.account })
    .from(externalInboxSources)
    .where(and(eq(externalInboxSources.companyId, companyId), eq(externalInboxSources.source, "linear")))
    .limit(1);
  const fromInbox = await readKey(source?.account ?? "");
  if (fromInbox) return fromInbox;
  return process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY?.trim() || null;
}
