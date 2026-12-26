import { definePlugin, runWorker, type PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { exportWorkflow, type ExportResult } from "./awp/export.js";
import { orderSteps, planWorkflow, type AwpPlanResult } from "./awp/plan.js";

const MANIFEST_DOCUMENT_KEY = "awp-manifest";
const MAX_MANIFEST_BYTES = 256 * 1024;
const PAGE_SIZE = 200;
const UNASSIGNABLE_AGENT_STATUSES = new Set(["terminated", "pending_approval"]);

type ImportedStep = {
  stepId: string;
  issueId: string;
  executor: string;
  assigneeAgentId: string | null;
};

type ImportResult = AwpPlanResult & {
  rootIssueId: string | null;
  steps: ImportedStep[];
  failed: { stepId: string | null; message: string } | null;
};

async function listAll<T>(fetchPage: (page: { limit: number; offset: number }) => Promise<T[]>): Promise<T[]> {
  const all: T[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await fetchPage({ limit: PAGE_SIZE, offset });
    all.push(...page);
    if (page.length < PAGE_SIZE) return all;
  }
}

function requireHumanOrSystemActor(context: PluginPerformActionContext): void {
  if (context.actor.type === "agent") throw new Error("AWP actions are not available to agents");
}

const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  locks.set(key, current);
  try {
    return await current;
  } finally {
    if (locks.get(key) === current) locks.delete(key);
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function mappingField(value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
}

function manifestField(params: Record<string, unknown>): string {
  const source = stringField(params.manifest);
  if (!source) throw new Error("manifest is required");
  if (new TextEncoder().encode(source).length > MAX_MANIFEST_BYTES) throw new Error("manifest is larger than 256 KiB");
  return source;
}

function companyField(params: Record<string, unknown>): string {
  const companyId = stringField(params.companyId);
  if (!companyId) throw new Error("companyId is required");
  return companyId;
}

const plugin = definePlugin({
  async setup(ctx) {
    const stepOriginKind = `plugin:${ctx.manifest.id}:step` as const;
    const rootOriginKind = `plugin:${ctx.manifest.id}:workflow` as const;

    async function plan(params: Record<string, unknown>): Promise<AwpPlanResult> {
      const companyId = companyField(params);
      const agents = await listAll((page) => ctx.agents.list({ companyId, ...page }));
      return planWorkflow(manifestField(params), {
        agents: agents.filter((agent) => !UNASSIGNABLE_AGENT_STATUSES.has(agent.status)).map((agent) => ({ id: agent.id, name: agent.name, urlKey: agent.urlKey })),
        agentMapping: mappingField(params.agentMapping),
      });
    }

    async function createStep<T>(create: () => Promise<T>): Promise<{ issue: T; message: null } | { issue: null; message: string }> {
      try {
        return { issue: await create(), message: null };
      } catch (cause) {
        return { issue: null, message: errorMessage(cause) };
      }
    }

    async function importWorkflow(params: Record<string, unknown>, context: PluginPerformActionContext): Promise<ImportResult> {
      requireHumanOrSystemActor(context);
      const resumeKey = stringField(params.rootIssueId);
      if (resumeKey) return withLock(`${companyField(params)}:${resumeKey}`, () => runImport(params, context));
      return runImport(params, context);
    }

    async function runImport(params: Record<string, unknown>, context: PluginPerformActionContext): Promise<ImportResult> {
      const companyId = companyField(params);
      const result = await plan(params);
      if (!result.plan) return { ...result, rootIssueId: null, steps: [], failed: null };
      const workflow = result.plan;
      const actor = { actorUserId: context.actor.userId, actorAgentId: context.actor.agentId, actorRunId: context.actor.runId };
      const projectId = stringField(params.projectId) ?? undefined;
      const userId = context.actor.userId;
      if (context.actor.type !== "user" || !userId) throw new Error("A signed-in user must run the import");
      const targets = [
        { stepId: null as string | null, assigneeAgentId: null as string | null, assigneeUserId: null as string | null },
        ...workflow.steps.map((step) => ({
          stepId: step.id,
          assigneeAgentId: step.assigneeAgentId,
          assigneeUserId: step.executor === "human" ? userId : null,
        })),
      ];
      for (const target of targets) {
        const decision = await ctx.authorization.policies.previewAssignment({
          companyId,
          actor: { type: "board", userId, companyIds: [companyId] },
          target: { projectId: projectId ?? null, assigneeAgentId: target.assigneeAgentId, assigneeUserId: target.assigneeUserId, status: "backlog" },
        });
        if (!decision.allowed) {
          throw new Error(`You are not allowed to create ${target.stepId ? `the task for step ${target.stepId}` : "the workflow task"}: ${decision.explanation}`);
        }
      }
      const resumeRootIssueId = stringField(params.rootIssueId);
      const issueIdByStep = new Map<string, string>();
      const steps: ImportedStep[] = [];
      let rootId: string;
      if (resumeRootIssueId) {
        const existingRoot = await ctx.issues.get(resumeRootIssueId, companyId);
        if (!existingRoot || existingRoot.originKind !== rootOriginKind || existingRoot.originId !== workflow.digest) {
          throw new Error("The task is not an import of this manifest");
        }
        rootId = existingRoot.id;
        const prefix = `${rootId}:`;
        const existing = await listAll((page) => ctx.issues.list({ companyId, originKind: stepOriginKind, ...page }));
        for (const issue of existing) {
          if (issue.parentId === rootId && issue.originId?.startsWith(prefix)) issueIdByStep.set(issue.originId.slice(prefix.length), issue.id);
        }
      } else {
        const created = await ctx.issues.create({
          companyId,
          projectId,
          title: workflow.title,
          description: workflow.description,
          status: "backlog",
          billingCode: workflow.billingCode,
          originKind: rootOriginKind,
          originId: workflow.digest,
          actor,
        });
        rootId = created.id;
      }
      const root = { id: rootId };
      try {
        await ctx.issues.documents.upsert({
          issueId: root.id,
          companyId,
          key: MANIFEST_DOCUMENT_KEY,
          title: `AWP manifest ${workflow.title}`,
          format: "markdown",
          body: ["```yaml", workflow.manifestYaml.trimEnd(), "```"].join("\n"),
          changeSummary: `Imported AWP manifest ${workflow.digest}`,
        });
      } catch (cause) {
        return { ...result, rootIssueId: root.id, steps, failed: { stepId: null, message: errorMessage(cause) } };
      }
      for (const step of orderSteps(workflow.steps)) {
        const existingIssueId = issueIdByStep.get(step.id);
        if (existingIssueId) {
          steps.push({ stepId: step.id, issueId: existingIssueId, executor: step.executor, assigneeAgentId: step.assigneeAgentId });
          continue;
        }
        const blockedByIssueIds = step.dependsOn.map((id) => issueIdByStep.get(id)).filter((id): id is string => Boolean(id));
        const created = await createStep(() => ctx.issues.create({
          companyId,
          projectId,
          parentId: root.id,
          title: step.title,
          description: step.description,
          status: step.executor === "agent" && step.assigneeAgentId ? "todo" : "backlog",
          assigneeAgentId: step.assigneeAgentId ?? undefined,
          assigneeUserId: step.executor === "human" ? actor.actorUserId ?? undefined : undefined,
          billingCode: workflow.billingCode,
          originKind: stepOriginKind,
          originId: `${root.id}:${step.id}`,
          blockedByIssueIds,
          actor,
        }));
        if (created.issue === null) return { ...result, rootIssueId: root.id, steps, failed: { stepId: step.id, message: created.message } };
        const issue = created.issue;
        issueIdByStep.set(step.id, issue.id);
        steps.push({ stepId: step.id, issueId: issue.id, executor: step.executor, assigneeAgentId: step.assigneeAgentId });
      }
      return { ...result, rootIssueId: root.id, steps, failed: null };
    }

    async function exportIssue(params: Record<string, unknown>, context: PluginPerformActionContext): Promise<ExportResult> {
      requireHumanOrSystemActor(context);
      const companyId = companyField(params);
      const issueId = stringField(params.issueId);
      if (!issueId) throw new Error("issueId is required");
      const root = await ctx.issues.get(issueId, companyId);
      if (!root) throw new Error(`Task not found: ${issueId}`);
      const all = await listAll((page) => ctx.issues.list({ companyId, ...page }));
      const children = all.filter((issue) => issue.parentId === root.id && issue.status !== "cancelled");
      const childIds = new Set(children.map((issue) => issue.id));
      const issues = await Promise.all(children.map(async (issue) => {
        const relations = await ctx.issues.relations.get(issue.id, companyId);
        return {
          id: issue.id,
          title: issue.title,
          description: issue.description,
          assigneeAgentId: issue.assigneeAgentId,
          blockedByIssueIds: relations.blockedBy.map((blocker) => blocker.id).filter((id) => childIds.has(id)),
        };
      }));
      const agents = await listAll((page) => ctx.agents.list({ companyId, ...page }));
      return exportWorkflow({
        name: root.title,
        description: root.description,
        ownerTeam: stringField(params.ownerTeam) ?? "paperclip",
        issues,
        agents: agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          urlKey: agent.urlKey,
          adapterType: agent.adapterType,
          model: stringField(agent.adapterConfig?.model),
        })),
      });
    }

    ctx.actions.register("plan", async (params, context) => {
      requireHumanOrSystemActor(context);
      return plan(params);
    });
    ctx.actions.register("import", importWorkflow);
    ctx.actions.register("export", exportIssue);
    ctx.data.register("issue-origin", async (params) => {
      const companyId = stringField(params.companyId);
      const issueId = stringField(params.issueId);
      if (!companyId || !issueId) return { kind: "none" };
      const issue = await ctx.issues.get(issueId, companyId);
      if (!issue) return { kind: "none" };
      if (issue.originKind === rootOriginKind) return { kind: "workflow", digest: issue.originId };
      if (issue.originKind === stepOriginKind) return { kind: "step", stepId: issue.originId?.split(":").pop() ?? null, rootIssueId: issue.parentId };
      return { kind: "none" };
    });
  },

  async onHealth() {
    return { status: "ok", message: "AWP plugin worker is running" };
  }
});

export default plugin;
runWorker(plugin, import.meta.url);
