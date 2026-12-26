import { definePlugin, runWorker, type PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { exportWorkflow, type ExportResult } from "./awp/export.js";
import { orderSteps, planWorkflow, type AwpPlanResult } from "./awp/plan.js";

const MANIFEST_DOCUMENT_KEY = "awp-manifest";
const MAX_MANIFEST_BYTES = 256 * 1024;

type ImportedStep = {
  stepId: string;
  issueId: string;
  executor: string;
  assigneeAgentId: string | null;
};

type ImportResult = AwpPlanResult & {
  rootIssueId: string | null;
  steps: ImportedStep[];
};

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
      const agents = await ctx.agents.list({ companyId, limit: 500 });
      return planWorkflow(manifestField(params), {
        agents: agents.map((agent) => ({ id: agent.id, name: agent.name, urlKey: agent.urlKey })),
        agentMapping: mappingField(params.agentMapping),
      });
    }

    async function importWorkflow(params: Record<string, unknown>, context: PluginPerformActionContext): Promise<ImportResult> {
      const companyId = companyField(params);
      const result = await plan(params);
      if (!result.plan) return { ...result, rootIssueId: null, steps: [] };
      const workflow = result.plan;
      const actor = { actorUserId: context.actor.userId, actorAgentId: context.actor.agentId, actorRunId: context.actor.runId };
      const projectId = stringField(params.projectId) ?? undefined;
      const root = await ctx.issues.create({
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
      await ctx.issues.documents.upsert({
        issueId: root.id,
        companyId,
        key: MANIFEST_DOCUMENT_KEY,
        title: `AWP manifest ${workflow.title}`,
        format: "markdown",
        body: ["```yaml", workflow.manifestYaml.trimEnd(), "```"].join("\n"),
        changeSummary: `Imported AWP manifest ${workflow.digest}`,
      });
      const issueIdByStep = new Map<string, string>();
      const steps: ImportedStep[] = [];
      for (const step of orderSteps(workflow.steps)) {
        const blockedByIssueIds = step.dependsOn.map((id) => issueIdByStep.get(id)).filter((id): id is string => Boolean(id));
        const issue = await ctx.issues.create({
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
        });
        issueIdByStep.set(step.id, issue.id);
        steps.push({ stepId: step.id, issueId: issue.id, executor: step.executor, assigneeAgentId: step.assigneeAgentId });
      }
      return { ...result, rootIssueId: root.id, steps };
    }

    async function exportIssue(params: Record<string, unknown>): Promise<ExportResult> {
      const companyId = companyField(params);
      const issueId = stringField(params.issueId);
      if (!issueId) throw new Error("issueId is required");
      const root = await ctx.issues.get(issueId, companyId);
      if (!root) throw new Error(`Issue not found: ${issueId}`);
      const all = await ctx.issues.list({ companyId, limit: 1000 });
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
      const agents = await ctx.agents.list({ companyId, limit: 500 });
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

    ctx.actions.register("plan", plan);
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
