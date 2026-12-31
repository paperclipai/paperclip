import { listTaskWorkspacesSchema, prepareWorkspaceRepositorySchema, selectTaskWorkspaceSchema } from "@paperclipai/shared";
import { badRequest } from "../errors.js";
import { executionWorkspaceRepositories, type Db } from "@paperclipai/db";
import { and, asc, eq, inArray } from "drizzle-orm";

export async function pendingTaskRepository(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; workspaceId: string | null; repositoryIds?: string[];
}) {
  if (input.repositoryIds?.length === 0) return null;
  if (!input.workspaceId) return null;
  const [repository] = await db.select({ id: executionWorkspaceRepositories.id }).from(executionWorkspaceRepositories)
    .where(and(eq(executionWorkspaceRepositories.companyId, input.companyId),
      eq(executionWorkspaceRepositories.executionWorkspaceId, input.workspaceId),
      eq(executionWorkspaceRepositories.requestedByIssueId, input.issueId),
      eq(executionWorkspaceRepositories.state, "pending"),
      ...(input.repositoryIds ? [inArray(executionWorkspaceRepositories.id, input.repositoryIds)] : [])))
    .orderBy(asc(executionWorkspaceRepositories.createdAt), asc(executionWorkspaceRepositories.id)).limit(1);
  return repository ?? null;
}

export async function pendingTaskRepositoryContinuation(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; runId: string; workspaceId: string | null;
}) {
  const repository = await pendingTaskRepository(db, input);
  return repository ? { kind: "same_agent" as const, summary: "Continue with the prepared task repository.",
    idempotencyKey: `task-repository:${input.issueId}:${repository.id}:${input.runId}` } : null;
}

function repositoryView(repo: Record<string, unknown>) {
  return { id: repo.id, repoUrl: repo.repoUrl, relativePath: repo.relativePath, requestedRef: repo.requestedRef,
    state: repo.state, pinnedCommit: repo.pinnedCommit, branchName: repo.branchName };
}

/** The workspace detail page exists only while isolated workspaces are enabled,
 * so callers pass the company prefix only then; a missing href means no page. */
function workspaceHref(prefix: string | null | undefined, id: unknown) {
  return prefix && typeof id === "string" ? { href: `/${encodeURIComponent(prefix)}/execution-workspaces/${encodeURIComponent(id)}` } : {};
}

function objectOrNull(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The API reads that return a workspace, and the field that holds it ("" is the response itself). */
const WORKSPACE_READ_FIELDS: Readonly<Record<string, string>> = {
  "GET /api/issues/{id}": "currentExecutionWorkspace",
  "GET /api/issues/{id}/workspace": "workspace",
  "GET /api/execution-workspaces/{id}": "",
};

/** True when an agent API result may hold a workspace, so the page prefix is read only then. */
export function apiResultMayHaveWorkspace(result: unknown) {
  const operationId = objectOrNull(result)?.operationId;
  return typeof operationId === "string" && Object.hasOwn(WORKSPACE_READ_FIELDS, operationId);
}

/**
 * Adds the workspace page href to an agent's API read of a task or workspace,
 * as get_workspace does. Without it the agent reads the missing href as "this
 * workspace has no page" and names the workspace instead of linking it.
 */
export function withWorkspacePageHref<T>(result: T, prefix: string | null | undefined, companyId: string): T {
  const response = objectOrNull(result);
  const operationId = response?.operationId;
  const data = objectOrNull(response?.data);
  if (!prefix || !response || response.ok !== true || !data || typeof operationId !== "string"
    || !Object.hasOwn(WORKSPACE_READ_FIELDS, operationId)) return result;
  const field = WORKSPACE_READ_FIELDS[operationId]!;
  const workspace = field ? objectOrNull(data[field]) : data;
  if (!workspace || workspace.companyId !== companyId || typeof workspace.id !== "string") return result;
  const linked = { ...workspace, ...workspaceHref(prefix, workspace.id) };
  return { ...response, data: field ? { ...data, [field]: linked } : linked } as T;
}

function workspacePage(rows: Array<Record<string, unknown>>, limit: number) {
  const workspaces: Array<Record<string, unknown>> = [];
  const result = () => ({ workspaces, limit, returnedCount: workspaces.length,
    hasMore: rows.length > workspaces.length,
    nextCursor: rows.length > workspaces.length ? workspaces.at(-1)!.id : null });
  for (const row of rows.slice(0, limit)) {
    workspaces.push(row);
    if (Buffer.byteLength(JSON.stringify(result())) <= 128 * 1024) continue;
    workspaces.pop();
    if (workspaces.length === 0) {
      const preview = { ...row };
      const truncatedFields: string[] = [];
      for (const [key, value] of Object.entries(row)) {
        if (typeof value !== "string") continue;
        const text = Array.from(value.slice(0, 2048)).slice(0, 1024).join("");
        if (text === value) continue;
        preview[key] = text;
        truncatedFields.push(key);
      }
      workspaces.push({ ...preview, truncatedFields });
    }
    break;
  }
  return result();
}

export async function callTaskWorkspaceTool(input: { name: string; arguments: Record<string, unknown>; apiUrl: string; token: string; companyId: string; issueId: string; workspaceRoot?: string; workspacePagePrefix?: string | null | Promise<string | null> }) {
  // The page prefix read overlaps the API round trip; it is awaited only once
  // the response is in hand, and a failed request never leaves it unobserved.
  const pagePrefix = Promise.resolve(input.workspacePagePrefix ?? null);
  pagePrefix.catch(() => undefined);
  let route = `/issues/${input.issueId}/workspace`;
  let method = "GET";
  let body: unknown;
  const page = input.name === "list_workspaces" ? listTaskWorkspacesSchema.parse(input.arguments) : null;
  switch (input.name) {
    case "get_workspace": break;
    case "list_workspaces": {
      const query = new URLSearchParams({ summary: "true", selectableForTask: "true", limit: String(page!.limit + 1) });
      if (page!.cursor) query.set("cursor", page!.cursor);
      route = `/companies/${input.companyId}/execution-workspaces?${query}`;
      break;
    }
    case "select_workspace": method = "PUT"; body = selectTaskWorkspaceSchema.parse(input.arguments); break;
    case "prepare_repository": method = "POST"; route += "/repositories"; body = prepareWorkspaceRepositorySchema.parse(input.arguments); break;
    default: throw badRequest("Unknown workspace tool");
  }
  const response = await fetch(`${input.apiUrl.replace(/\/+$/, "").replace(/\/api$/, "")}/api${route}`, { method, headers: { Authorization: `Bearer ${input.token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : `Workspace tool failed (${response.status})`);
  if (page) {
    const prefix = await pagePrefix;
    return workspacePage(result.map((row: Record<string, unknown>) => ({ ...row, ...workspaceHref(prefix, row.id) })), page.limit);
  }
  if (input.name === "prepare_repository") {
    const { operationId, ...rest } = result;
    return { ...rest, ...(result.repository ? { repository: repositoryView(result.repository) } : {}), preparationId: operationId,
      ...(result.kind === "requires_next_admission" ? { instruction: "The repository is staged for the next admission. If unfinished work needs this checkout, finish independent work, then call paperclip_finish with reportedWorkDisposition=\"yielded\" and omit continuation (or use null). Paperclip will select the saved workspace continuation. Repository admission is routine setup; do not call paperclip_block or ask the user to restart. No timer is needed." } : {}),
    };
  }
  if (input.name === "get_workspace") {
    const workspace = result.workspace;
    const prefix = workspace ? await pagePrefix : null;
    return { issueId: result.issueId, bindingRevision: result.bindingRevision, selection: result.selection,
      pendingSelection: result.pendingSelection, pendingSelectionStale: result.pendingSelectionStale ?? null,
      cwd: input.workspaceRoot ?? null,
      workspace: workspace ? { id: workspace.id, projectId: workspace.projectId, mode: workspace.mode, status: workspace.status,
        ...workspaceHref(prefix, workspace.id) } : null,
      repositories: (result.repositories ?? []).map(repositoryView),
      capabilities: result.capabilities, fileLocations: result.fileLocations };
  }
  return result;
}
