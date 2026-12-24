import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { agents, pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import type { MemberAgentScopeResult } from "@paperclipai/plugin-sdk";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import { forbidden, HttpError } from "../errors.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { getActorTeamIds, readOncePerRequest } from "./authorization-read-scope.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

const ids = z.array(z.string().refine(isCanonicalUuid)).max(10_000);
const scopeSchema = z.strictObject({
  revision: z.string().max(128).regex(/\S/),
  agentIds: z.strictObject({ discover: ids, chat: ids, assignTask: ids }),
});

export type MemberAgentScopeInput = {
  actor: AuthorizationActor;
  companyId: string;
  binding: Readonly<{ companyId: string; userId: string; pluginId: string }> | null;
};

async function readProviderScope(db: Db, companyId: string, userId: string, pluginId: string) {
  const [[provider], activeTeamIds] = await Promise.all([
    db.select({ key: plugins.pluginKey, version: plugins.version })
      .from(plugins)
      .innerJoin(pluginConfig, and(eq(pluginConfig.pluginId, plugins.id), eq(pluginConfig.companyId, companyId)))
      .leftJoin(pluginCompanySettings, and(
        eq(pluginCompanySettings.pluginId, plugins.id), eq(pluginCompanySettings.companyId, companyId),
      ))
      .where(and(
        eq(plugins.id, pluginId), eq(plugins.status, "ready"),
        sql`${plugins.manifestJson}->'capabilities' @> '["agents.scope.provide"]'::jsonb`,
        or(isNull(pluginCompanySettings.enabled), eq(pluginCompanySettings.enabled, true)),
      )),
    getActorTeamIds(db, companyId, "user", userId),
  ]);
  const worker = getRegisteredPluginWorkerManager(db)?.getWorker(pluginId);
  if (!provider || worker?.status !== "running"
    || worker.manifest?.id !== provider.key || worker.manifest.version !== provider.version
    || !worker.manifest.capabilities.includes("agents.scope.provide")
    || !worker.supportedMethods.includes("agents.scope.resolve")) return null;

  const { revision, agentIds } = scopeSchema.parse(await worker.call(
    "agents.scope.resolve", { companyId, userId, activeTeamIds }, 1_000,
  ));
  const rows = agentIds.discover.length ? await db.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, agentIds.discover))) : [];
  const visible = new Set(rows.map(({ id }) => id));
  const narrow = (values: string[]) => Object.freeze([...new Set(values)].filter((id) => visible.has(id)));
  return Object.freeze({
    revision,
    agentIds: Object.freeze({
      discover: narrow(agentIds.discover),
      chat: narrow(agentIds.chat),
      assignTask: narrow(agentIds.assignTask),
    }),
  });
}

export async function resolveMemberAgentScope(
  db: Db,
  { actor, companyId, binding }: MemberAgentScopeInput,
): Promise<MemberAgentScopeResult | null> {
  if (binding === null) return null;
  const { userId } = actor;
  if (actor.type !== "board" || !userId || actor.supportSession
    || !actor.source || !["session", "cloud_tenant", "board_key", "mcp_oauth"].includes(actor.source)
    || binding?.companyId !== companyId || binding.userId !== userId
    || !actor.companyIds?.includes(companyId)) {
    throw forbidden("Company member required");
  }
  const { pluginId } = binding;
  const decision = await authorizationService(db).decide({
    actor: { ...actor, ignoreInstanceAdmin: true },
    action: "agent:read",
    resource: { type: "company", companyId },
  });
  if (!decision.allowed) throw forbidden("Company member required");
  const scope = await readOncePerRequest(
    `member-agent-scope:${JSON.stringify([companyId, userId, pluginId])}`,
    () => readProviderScope(db, companyId, userId, pluginId).catch(() => null),
  );
  if (!scope) throw new HttpError(503, "Member agent scope unavailable");
  return scope;
}
