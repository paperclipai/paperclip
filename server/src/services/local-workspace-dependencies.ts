import { and, asc, desc, eq, gt, isNotNull, notExists, sql } from "drizzle-orm";
import { agents, environments, executionWorkspaces, type Db } from "@paperclipai/db";

/** Core writes a runnerTaskWorkspaceOwner binding only while a
 * paperclip_runner agent prepares a task directory in a plugin environment, so
 * the bound environment's storage holds the files. The agent's current adapter
 * does not move them: an agent switched to headless or another adapter after
 * the run still leaves its task directories with the provider. The binding is
 * proven against a same-company agent and the matching plugin environment. */
export function localWorkspaceDependencyWhere(db: Pick<Db, "select">) {
  const taskOwner = sql`${executionWorkspaces.metadata}->'runnerTaskWorkspaceOwner'`;
  const pluginTaskWorkspace = db.select({ id: agents.id }).from(agents).innerJoin(environments,
    sql`${environments.id}::text = ${taskOwner}->>'environmentId'`).where(and(
    eq(executionWorkspaces.providerType, "adapter_managed"),
    eq(agents.companyId, executionWorkspaces.companyId),
    sql`${agents.id}::text = ${taskOwner}->>'agentId'`, eq(environments.driver, "plugin"),
    sql`jsonb_typeof(${taskOwner}) = 'object'`,
    sql`jsonb_typeof(${taskOwner}->'agentId') = 'string'`,
    sql`jsonb_typeof(${taskOwner}->'environmentId') = 'string'`,
    sql`jsonb_typeof(${taskOwner}->'pluginKey') = 'string'`,
    sql`jsonb_typeof(${taskOwner}->'driverKey') = 'string'`,
    sql`jsonb_typeof(${environments.config}->'pluginKey') = 'string'`,
    sql`jsonb_typeof(${environments.config}->'driverKey') = 'string'`,
    sql`btrim(${taskOwner}->>'pluginKey') <> ''`, sql`btrim(${taskOwner}->>'driverKey') <> ''`,
    sql`${environments.config}->>'pluginKey' = ${taskOwner}->>'pluginKey'`,
    sql`${environments.config}->>'driverKey' = ${taskOwner}->>'driverKey'`,
  ));
  return and(
    isNotNull(executionWorkspaces.cwd), sql`${executionWorkspaces.providerType} <> 'plugin'`,
    sql`coalesce(${executionWorkspaces.metadata}->'remoteWorkspace'->>'schema', '') <> 'paperclip.remote-workspace.v1'`,
    notExists(pluginTaskWorkspace),
  );
}

export async function listLocalWorkspaceCompanies(db: Pick<Db, "selectDistinct" | "select">, input: { after?: string; limit: number }) {
  const rows = await db.selectDistinct({ companyId: executionWorkspaces.companyId }).from(executionWorkspaces)
    .where(and(localWorkspaceDependencyWhere(db), input.after ? gt(executionWorkspaces.companyId, input.after) : undefined))
    .orderBy(asc(executionWorkspaces.companyId)).limit(input.limit);
  return rows.map(row => row.companyId);
}

export async function listLocalWorkspaces(db: Pick<Db, "select">, input: { after?: string; limit: number }) {
  const depth = sql<number>`length(${executionWorkspaces.cwd})`;
  const cursor = input.after?.match(/^(\d{1,9}):([0-9a-f-]{36})$/);
  if (input.after && !cursor) throw new Error("local_workspace_cursor_invalid");
  const rows = await db.select({ companyId: executionWorkspaces.companyId, workspaceId: executionWorkspaces.id, depth })
    .from(executionWorkspaces).where(and(localWorkspaceDependencyWhere(db), cursor
      ? sql`(${depth} < ${Number(cursor[1])} or (${depth} = ${Number(cursor[1])} and ${executionWorkspaces.id} > ${cursor[2]}::uuid))`
      : undefined))
    .orderBy(desc(depth), asc(executionWorkspaces.id)).limit(input.limit);
  return rows.map(row => ({ companyId: row.companyId, workspaceId: row.workspaceId, cursor: `${Number(row.depth)}:${row.workspaceId}` }));
}

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Why one workspace counts as a local disk dependency, in words that name
 * only the failed check. It never includes the directory path. */
export async function describeLocalWorkspaceDependency(db: Pick<Db, "select">, workspace: {
  companyId: string; providerType: string; metadata: Record<string, unknown> | null;
}): Promise<string> {
  const owner = workspace.metadata?.runnerTaskWorkspaceOwner;
  if (owner === undefined || owner === null) return `${workspace.providerType}, no runner owner binding`;
  const prefix = `${workspace.providerType}, runner owner`;
  if (workspace.providerType !== "adapter_managed") return `${prefix} binding on non-adapter storage`;
  const binding = typeof owner === "object" && !Array.isArray(owner) ? owner as Record<string, unknown> : null;
  if (!binding || ![binding.agentId, binding.environmentId, binding.pluginKey, binding.driverKey].every(nonEmptyString))
    return `${prefix} binding is incomplete`;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const [agent] = uuid.test(binding.agentId as string) ? await db.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.id, binding.agentId as string), eq(agents.companyId, workspace.companyId))).limit(1) : [];
  if (!agent) return `${prefix} agent is not in this company`;
  const [environment] = uuid.test(binding.environmentId as string) ? await db.select({ driver: environments.driver, config: environments.config })
    .from(environments).where(eq(environments.id, binding.environmentId as string)).limit(1) : [];
  if (!environment) return `${prefix} environment is missing`;
  if (environment.driver !== "plugin") return `${prefix} environment is not a plugin environment`;
  const config = environment.config as Record<string, unknown> | null;
  if (config?.pluginKey !== binding.pluginKey || config?.driverKey !== binding.driverKey) return `${prefix} environment keys differ`;
  return `${prefix} binding was not matched`;
}
