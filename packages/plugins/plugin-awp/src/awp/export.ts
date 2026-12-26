import { validateText } from "@agenticworkflowprotocol/validator";
import { stringify } from "yaml";
import { AWP_V1, type AwpDiagnostic } from "./plan.js";

export type ExportIssue = {
  id: string;
  title: string;
  description: string | null;
  assigneeAgentId: string | null;
  blockedByIssueIds: string[];
};

export type ExportAgent = {
  id: string;
  name: string;
  urlKey: string;
  adapterType: string;
  model: string | null;
};

export type ExportInput = {
  name: string;
  description: string | null;
  ownerTeam: string;
  issues: ExportIssue[];
  agents: ExportAgent[];
};

export type ExportResult = {
  yaml: string;
  valid: boolean;
  diagnostics: AwpDiagnostic[];
  notes: string[];
};

function slug(value: string, fallback: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/g, "");
  return /^[a-z]/.test(cleaned) ? cleaned : fallback;
}

function uniqueIds(values: string[]): string[] {
  const used = new Set<string>();
  return values.map((value) => {
    let candidate = value;
    for (let suffix = 2; used.has(candidate); suffix += 1) {
      const tail = `-${suffix}`;
      candidate = `${value.slice(0, 63 - tail.length).replace(/-+$/g, "")}${tail}`;
    }
    used.add(candidate);
    return candidate;
  });
}

export function exportWorkflow(input: ExportInput): ExportResult {
  const notes: string[] = [];
  const stepIds = uniqueIds(input.issues.map((issue, index) => slug(issue.title.split(": ").pop() ?? issue.title, `step-${index + 1}`)));
  const stepIdByIssue = new Map(input.issues.map((issue, index) => [issue.id, stepIds[index]]));
  const usedAgents = input.agents.filter((agent) => input.issues.some((issue) => issue.assigneeAgentId === agent.id));
  const agentIds = uniqueIds(usedAgents.map((agent, index) => slug(agent.urlKey || agent.name, `agent-${index + 1}`)));
  const agentIdByAgent = new Map(usedAgents.map((agent, index) => [agent.id, agentIds[index]]));
  let expressions = false;
  const steps = input.issues.map((issue, index) => {
    const dependsOn = issue.blockedByIssueIds.map((id) => stepIdByIssue.get(id)).filter((id): id is string => Boolean(id));
    const agent = issue.assigneeAgentId ? agentIdByAgent.get(issue.assigneeAgentId) : undefined;
    const source = issue.description?.trim() || issue.title;
    const task = source.replaceAll("${{", "{{");
    if (task !== source) expressions = true;
    if (!agent) {
      notes.push(`The issue "${issue.title}" has no agent. It became an approval step.`);
      return { id: stepIds[index], type: "approval", ...(dependsOn.length > 0 ? { dependsOn } : {}), approval: { message: task.slice(0, 2000) } };
    }
    return { id: stepIds[index], agent, ...(dependsOn.length > 0 ? { dependsOn } : {}), task };
  });
  const needsApprovers = steps.some((step) => "approval" in step);
  const manifest = {
    apiVersion: AWP_V1,
    kind: "Workflow",
    metadata: { name: slug(input.name, "workflow") },
    spec: {
      version: "0.1.0",
      ...(input.description ? { description: input.description.slice(0, 1000) } : {}),
      owner: { team: input.ownerTeam },
      classification: "internal",
      risk: { level: "medium" },
      budget: { maxCostUsd: 10, maxSteps: Math.max(steps.length, 1), maxDuration: "24h" },
      ...(needsApprovers ? { approval: { approvers: [{ role: "board" }] } } : {}),
      agents: usedAgents.map((agent, index) => ({
        id: agentIds[index],
        model: { provider: slug(agent.adapterType, "provider"), name: agent.model ?? agent.adapterType },
      })),
      workflow: steps,
      permissions: { default: "deny" },
    },
  };
  if (expressions) notes.push("Issue text contained AWP expressions. The export writes them as plain text, because the exported steps declare no outputs.");
  notes.push("Budget, classification, risk level and permissions are defaults. Review them before you use the manifest.");
  const yaml = stringify(manifest, { lineWidth: 0 });
  const result = validateText(yaml, { file: "export.yaml" });
  const diagnostics = result.documents.flatMap((document) =>
    document.diagnostics.map((entry) => ({
      severity: entry.severity === "error" ? "error" as const : "warning" as const,
      code: entry.code,
      path: entry.path,
      message: entry.message,
    })),
  );
  return { yaml, valid: !diagnostics.some((entry) => entry.severity === "error"), diagnostics, notes };
}
