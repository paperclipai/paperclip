import { and, eq, ne } from "drizzle-orm";
import { agents, companyDefaultModels, toolConnections, type Db } from "@paperclipai/db";
import {
  CURRENT_AGENT_MODELS, DEFAULT_MODEL_CATEGORIES, DEFAULT_MODEL_FALLBACKS, BLOCKED_AGENT_MODEL_MESSAGE,
  applyDefaultModelToNewAgent, currentAgentModel, isBlockedAgentModel, isOutdatedAgentModel,
  updateCompanyDefaultModelSchema,
  type AiAuthMethod, type AiProvider, type CompanyDefaultModel, type CompanyDefaultModelsView,
  type DefaultModelAgentUsage, type DefaultModelCategory, type DefaultModelConnectionChoice,
  type ResolvedDefaultModel, type UpdateCompanyDefaultModel,
} from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { readBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { aiConnectionService } from "./ai-connections.js";
import { logActivity } from "./activity-log.js";

function modelOf(config: unknown): string | null {
  const model = (config as Record<string, unknown> | null | undefined)?.model;
  return typeof model === "string" && model.trim() ? model.trim() : null;
}

function connectionIdOf(runtimeConfig: unknown): string | null {
  const binding = (runtimeConfig as { aiConnection?: { connectionId?: unknown } } | null | undefined)?.aiConnection;
  return typeof binding?.connectionId === "string" ? binding.connectionId : null;
}

/** Throws 422 when a configuration names a blocked model (gpt-6.1-sol). */
export function assertAgentModelAllowed(adapterConfig: unknown) {
  const model = modelOf(adapterConfig);
  if (model && isBlockedAgentModel(model)) {
    throw unprocessable(BLOCKED_AGENT_MODEL_MESSAGE, { code: "agent_model_blocked", model });
  }
}

export function companyDefaultModelService(db: Db) {
  async function rows(companyId: string) {
    return db.select().from(companyDefaultModels).where(eq(companyDefaultModels.companyId, companyId));
  }

  async function defaults(companyId: string): Promise<CompanyDefaultModel[]> {
    const saved = await rows(companyId);
    return DEFAULT_MODEL_CATEGORIES.map((category) => {
      const row = saved.find((candidate) => candidate.category === category);
      return row
        ? { category, connectionId: row.connectionId, grantId: row.grantId, aiProvider: row.provider as AiProvider, model: row.model, configured: true }
        : { category, connectionId: null, grantId: null, aiProvider: null, model: DEFAULT_MODEL_FALLBACKS[category], configured: false };
    });
  }

  async function connections(companyId: string, userId: string): Promise<DefaultModelConnectionChoice[]> {
    const list = await aiConnectionService(db).list(companyId, userId);
    return list.flatMap((row) => {
      if (row.ownership !== "shared" || row.routing) return [];
      const models = CURRENT_AGENT_MODELS.filter((model) => model.aiProvider === row.provider).map((model) => model.id);
      if (models.length === 0) return [];
      return [{ connectionId: row.id, grantId: row.grantId, name: row.name, aiProvider: row.provider, method: row.method, status: row.status, models }];
    });
  }

  async function agentUsage(companyId: string, current: CompanyDefaultModel[]): Promise<DefaultModelAgentUsage[]> {
    const list = await db.select({ id: agents.id, name: agents.name, adapterConfig: agents.adapterConfig,
      runtimeConfig: agents.runtimeConfig, metadata: agents.metadata })
      .from(agents).where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
    return list.map((agent) => {
      const model = modelOf(agent.adapterConfig);
      const builtIn = Boolean(readBuiltInAgentMarker(agent.metadata));
      const connectionId = connectionIdOf(agent.runtimeConfig);
      const matches = (row: CompanyDefaultModel) => model === row.model && (!row.connectionId || row.connectionId === connectionId);
      const preferred: DefaultModelCategory = builtIn ? "light" : "everyday";
      const category = current.find((row) => row.category === preferred && matches(row))?.category
        ?? current.find(matches)?.category ?? null;
      return { id: agent.id, name: agent.name, model, builtIn, outdated: isOutdatedAgentModel(model) || isBlockedAgentModel(model), category };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  async function view(companyId: string, userId: string, canManage: boolean): Promise<CompanyDefaultModelsView> {
    const current = await defaults(companyId);
    return {
      canManage,
      defaults: current,
      connections: canManage ? await connections(companyId, userId) : [],
      agents: await agentUsage(companyId, current),
      models: [...CURRENT_AGENT_MODELS],
    };
  }

  async function configure(companyId: string, userId: string, input: UpdateCompanyDefaultModel) {
    const data = updateCompanyDefaultModelSchema.parse(input);
    const choice = (await connections(companyId, userId))
      .find((row) => row.connectionId === data.connectionId && row.grantId === data.grantId);
    if (!choice) throw forbidden("Choose a shared AI connection you can use");
    const model = currentAgentModel(data.model)!;
    if (choice.aiProvider !== model.aiProvider) {
      throw unprocessable(`${model.label} does not run on ${choice.name}`, { code: "incompatible_connection" });
    }
    const values = { companyId, category: data.category, provider: choice.aiProvider, connectionId: choice.connectionId,
      grantId: choice.grantId, model: model.id, updatedByUserId: userId, updatedAt: new Date() };
    await db.insert(companyDefaultModels).values(values)
      .onConflictDoUpdate({ target: [companyDefaultModels.companyId, companyDefaultModels.category], set: values });
    await logActivity(db, { companyId, actorType: "user", actorId: userId, action: "default_model.configured",
      entityType: "company", entityId: companyId,
      details: { category: data.category, model: model.id, connectionId: choice.connectionId } });
    return (await defaults(companyId)).find((row) => row.category === data.category)!;
  }

  /**
   * The default for a category. Without a saved row it falls back to the
   * built-in model with no connection, so the caller's own binding rules apply.
   */
  async function resolve(companyId: string, category: DefaultModelCategory): Promise<ResolvedDefaultModel> {
    const [row] = await db.select().from(companyDefaultModels)
      .where(and(eq(companyDefaultModels.companyId, companyId), eq(companyDefaultModels.category, category)));
    if (!row || !currentAgentModel(row.model)) return { category, model: DEFAULT_MODEL_FALLBACKS[category], binding: null };
    // A deleted connection leaves no binding; the hire path re-validates access either way.
    const method = await connectionMethod(companyId, row.connectionId);
    return {
      category, model: row.model,
      binding: method ? { provider: row.provider as AiProvider, method, mode: "shared", connectionId: row.connectionId, grantId: row.grantId } : null,
    };
  }

  async function connectionMethod(companyId: string, connectionId: string): Promise<AiAuthMethod | null> {
    const [row] = await db.select({ config: toolConnections.config }).from(toolConnections)
      .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, connectionId)));
    const method = (row?.config as { ai?: { method?: unknown } } | null | undefined)?.ai?.method;
    return method === "subscription" || method === "api_key" ? method : null;
  }

  /** Fills a new agent's model from the company default unless one was given. */
  async function applyToNewAgent<T extends { adapterType?: string | null; adapterConfig?: Record<string, unknown> | null; runtimeConfig?: Record<string, unknown> | null }>(
    companyId: string, category: DefaultModelCategory, input: T,
  ): Promise<T> {
    const applied = applyDefaultModelToNewAgent(
      { adapterType: input.adapterType ?? "process", adapterConfig: input.adapterConfig, runtimeConfig: input.runtimeConfig },
      await resolve(companyId, category),
    );
    return applied ? { ...input, ...applied } : input;
  }

  return { defaults, view, configure, resolve, applyToNewAgent };
}
