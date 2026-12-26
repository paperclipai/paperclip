import { manifestDigest, migrateToV1, validateText } from "@agenticworkflowprotocol/validator";
import { parse } from "yaml";

export const AWP_V1 = "awp.agenticworkflowprotocol.org/v1";

export type AwpDiagnostic = {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
  line?: number;
};

export type AwpExecutor = "agent" | "human" | "operator";

export type AwpPlannedStep = {
  id: string;
  type: string;
  executor: AwpExecutor;
  title: string;
  description: string;
  dependsOn: string[];
  awpAgentId: string | null;
  assigneeAgentId: string | null;
  assigneeAgentName: string | null;
  notes: string[];
};

export type AwpPlan = {
  name: string;
  version: string;
  apiVersion: string;
  digest: string;
  title: string;
  description: string;
  billingCode: string;
  manifestYaml: string;
  steps: AwpPlannedStep[];
  notEnforced: string[];
  notes: string[];
};

export type AwpPlanResult = {
  valid: boolean;
  diagnostics: AwpDiagnostic[];
  plan: AwpPlan | null;
};

export type AwpAgentCandidate = {
  id: string;
  name: string;
  urlKey: string;
};

export type AwpPlanOptions = {
  agents?: AwpAgentCandidate[];
  agentMapping?: Record<string, string>;
};

type Json = Record<string, unknown>;

const HUMAN_STEP_TYPES = new Set(["approval", "input"]);
const OPERATOR_STEP_TYPES = new Set(["tool", "command", "workflow"]);
const GOVERNANCE_BLOCKS: Array<[string, string]> = [
  ["budget", "budget limits"],
  ["permissions", "tool permissions"],
  ["policies", "policies"],
  ["approval", "approval rules for tools"],
  ["dataPolicy", "data policy"],
  ["modelPolicy", "model policy"],
  ["audit", "audit configuration"],
];

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function fence(language: string, body: string): string {
  return ["```" + language, body.trimEnd(), "```"].join("\n");
}

function collectDiagnostics(source: string): AwpDiagnostic[] {
  const result = validateText(source, { file: "manifest.yaml" });
  return result.documents.flatMap((document) =>
    document.diagnostics.map((entry) => ({
      severity: entry.severity === "error" ? "error" as const : "warning" as const,
      code: entry.code,
      path: entry.path,
      message: entry.message,
      ...(entry.source?.line ? { line: entry.source.line } : {}),
    })),
  );
}

function failure(diagnostics: AwpDiagnostic[], code: string, message: string): AwpPlanResult {
  return {
    valid: false,
    diagnostics: [...diagnostics, { severity: "error", code, path: "", message }],
    plan: null,
  };
}

function resolveAgent(awpAgentId: string, options: AwpPlanOptions): AwpAgentCandidate | null {
  const candidates = options.agents ?? [];
  const mapped = options.agentMapping?.[awpAgentId];
  if (mapped) return candidates.find((agent) => agent.id === mapped) ?? null;
  const wanted = normalise(awpAgentId);
  return candidates.find((agent) => normalise(agent.urlKey) === wanted || normalise(agent.name) === wanted) ?? null;
}

function outputLines(step: Json): string[] {
  const outputs = records(step.outputs);
  if (outputs.length === 0) return [];
  const lines = ["", "## Outputs", "", "Write each output as a task document with the given key."];
  for (const output of outputs) {
    const name = text(output.name) ?? "output";
    lines.push("", `- \`awp-output-${name}\`${text(output.description) ? `: ${output.description}` : ""}`);
    if (isRecord(output.schema)) {
      lines.push("", "The value must be JSON that satisfies this schema:", "", fence("json", JSON.stringify(output.schema, null, 2)));
    }
  }
  return lines;
}

function inputLines(step: Json, body: string): string[] {
  const references = [...body.matchAll(/steps\.([a-z][a-z0-9-]*)\.outputs\.([A-Za-z0-9_-]+)/g)];
  if (references.length === 0) return [];
  const seen = new Set<string>();
  const lines = ["", "## Inputs from earlier steps", ""];
  for (const [, stepId, output] of references) {
    const key = `${stepId}.${output}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- \`steps.${stepId}.outputs.${output}\` is the document \`awp-output-${output}\` of the task for step \`${stepId}\`.`);
  }
  return lines;
}

function conditionLines(step: Json): string[] {
  const lines: string[] = [];
  const when = text(step.when);
  if (when) lines.push("", `Run this step only when \`${when}\` is true. If it is false, cancel this task.`);
  if (isRecord(step.forEach)) {
    lines.push("", `Run this step one time for each item of \`${String(step.forEach.items ?? "?")}\` (at most ${String(step.forEach.maxItems ?? "?")} items).`);
  }
  return lines;
}

function httpRequestLines(tool: Json, httpApis: Json[]): string[] | null {
  const api = httpApis.find((entry) => text(entry.name) !== null && text(entry.name) === text(tool.server));
  if (!api) return null;
  const operation = records(api.operations).find((entry) => text(entry.name) === text(tool.name));
  if (!operation) return null;
  const url = `${(text(api.baseUrl) ?? "").replace(/\/$/, "")}${text(operation.path) ?? ""}`;
  const query = strings(operation.query);
  const secret = isRecord(api.auth) ? text(api.auth.secretRef) : null;
  return [
    "",
    `The tool is an operation of the HTTP API \`${text(api.name)}\` that the manifest declares. The request is \`${text(operation.method) ?? "?"} ${url}\`.`,
    ...(query.length > 0 ? [`Query parameters from the arguments: ${query.map((name) => `\`${name}\``).join(", ")}.`] : []),
    ...(text(operation.body) ? [`The argument \`${text(operation.body)}\` is the JSON request body.`] : []),
    ...(secret ? [`The credential is the secret \`${secret}\`. It is not in the manifest.`] : []),
  ];
}

function stepBody(step: Json, type: string, httpApis: Json[]): { summary: string; body: string[] } {
  if (type === "tool" && isRecord(step.tool)) {
    const action = [text(step.tool.server), text(step.tool.name) ?? "?"].filter(Boolean).join(".");
    return {
      summary: `tool ${action}`,
      body: [
        `Call the tool \`${action}\` one time with these arguments. AWP requires that no model takes part in this call.`,
        "",
        fence("json", JSON.stringify(isRecord(step.args) ? step.args : {}, null, 2)),
        ...(httpRequestLines(step.tool, httpApis) ?? []),
        ...(isRecord(step.argsSchema) ? ["", "The arguments must satisfy this schema before the call:", "", fence("json", JSON.stringify(step.argsSchema, null, 2))] : []),
      ],
    };
  }
  if (type === "command") {
    return {
      summary: "command",
      body: ["Run this command in the given image.", "", fence("sh", String(step.command ?? "")), ...(text(step.image) ? ["", `Image: \`${step.image}\``] : [])],
    };
  }
  if (type === "workflow" && isRecord(step.workflow)) {
    const reference = `${String(step.workflow.ref ?? "?")}${text(step.workflow.version) ? ` ${step.workflow.version}` : ""}`;
    return {
      summary: `workflow ${reference}`,
      body: [`Start the workflow \`${reference}\` with these inputs.`, "", fence("json", JSON.stringify(step.workflow.inputs ?? {}, null, 2))],
    };
  }
  if (type === "approval") {
    const message = isRecord(step.approval) ? text(step.approval.message) : null;
    return { summary: "human approval", body: [message ?? "A human must approve before the next steps start.", "", "Set this task to done to approve. Cancel it to reject."] };
  }
  if (type === "input") {
    return {
      summary: "human input",
      body: ["A human must answer before the next steps start.", "", fence("json", JSON.stringify(step.input ?? {}, null, 2)), "", "Write the answer as the task document `awp-output-answer`."],
    };
  }
  return { summary: `agent ${text(step.agent) ?? "?"}`, body: [text(step.task) ?? "No task text."] };
}

function planStep(step: Json, index: number, name: string, options: AwpPlanOptions, httpApis: Json[]): AwpPlannedStep {
  const id = text(step.id) ?? `step-${index + 1}`;
  const type = text(step.type) ?? "agent";
  const executor: AwpExecutor = HUMAN_STEP_TYPES.has(type) ? "human" : OPERATOR_STEP_TYPES.has(type) ? "operator" : "agent";
  const awpAgentId = executor === "agent" ? text(step.agent) : null;
  const agent = awpAgentId ? resolveAgent(awpAgentId, options) : null;
  const { summary, body } = stepBody(step, type, httpApis);
  const notes: string[] = [];
  if (executor === "agent" && !agent) notes.push(`No Paperclip agent matches the AWP agent "${awpAgentId ?? "?"}". The task has no assignee.`);
  if (executor === "operator") notes.push(`A ${type} step runs without a model. Paperclip has no executor for it. The task has no assignee.`);
  const description = [
    `Step \`${id}\` of the AWP workflow \`${name}\` (${summary}).`,
    "",
    ...body,
    ...conditionLines(step),
    ...inputLines(step, JSON.stringify(step)),
    ...outputLines(step),
    ...(executor === "operator" ? ["", "Do not assign this task to an agent. An agent would put a model into a step that must not have one."] : []),
  ].join("\n");
  return {
    id,
    type,
    executor,
    title: `${name}: ${id}`,
    description,
    dependsOn: strings(step.dependsOn),
    awpAgentId,
    assigneeAgentId: agent?.id ?? null,
    assigneeAgentName: agent?.name ?? null,
    notes,
  };
}

function rootDescription(spec: Json, name: string, version: string, digest: string, notEnforced: string[]): string {
  const owner = isRecord(spec.owner) ? text(spec.owner.team) : null;
  const risk = isRecord(spec.risk) ? text(spec.risk.level) : null;
  const facts = [
    `- Workflow: \`${name}\` ${version}`,
    `- Manifest digest: \`${digest}\``,
    ...(owner ? [`- Owner: ${owner}`] : []),
    ...(text(spec.classification) ? [`- Classification: ${spec.classification}`] : []),
    ...(risk ? [`- Risk level: ${risk}`] : []),
  ];
  return [
    text(spec.description) ?? `AWP workflow ${name}.`,
    "",
    ...facts,
    "",
    "Each step of the workflow is a child task. A step task is blocked by the tasks of the steps it depends on.",
    "The manifest is the document `awp-manifest` of this task.",
    ...(notEnforced.length > 0 ? ["", `The manifest declares ${notEnforced.join(", ")}. This import records them in the manifest document. It does not enforce them.`] : []),
  ].join("\n");
}

export function planWorkflow(source: string, options: AwpPlanOptions = {}): AwpPlanResult {
  const diagnostics = collectDiagnostics(source);
  if (diagnostics.some((entry) => entry.severity === "error")) return { valid: false, diagnostics, plan: null };
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch {
    return failure(diagnostics, "awp.parse", "The manifest is not valid YAML.");
  }
  if (!isRecord(parsed) || parsed.kind !== "Workflow") {
    return failure(diagnostics, "awp.kind", "Only a manifest of kind Workflow can be imported.");
  }
  const notes: string[] = [];
  let manifest = parsed;
  if (manifest.apiVersion !== AWP_V1) {
    const migrated = migrateToV1(manifest);
    manifest = migrated.document as Json;
    notes.push(`The manifest was converted from ${String(parsed.apiVersion)} to ${AWP_V1}.`, ...migrated.notes);
  }
  const metadata = isRecord(manifest.metadata) ? manifest.metadata : {};
  const spec = isRecord(manifest.spec) ? manifest.spec : {};
  const name = text(metadata.name) ?? "workflow";
  const version = text(spec.version) ?? "0.0.0";
  const digest = manifestDigest(manifest);
  const notEnforced = GOVERNANCE_BLOCKS.filter(([key]) => spec[key] !== undefined).map(([, label]) => label);
  const httpApis = records(spec.httpApis);
  const steps = records(spec.workflow).map((step, index) => planStep(step, index, name, options, httpApis));
  return {
    valid: true,
    diagnostics,
    plan: {
      name,
      version,
      apiVersion: AWP_V1,
      digest,
      title: `${name} ${version}`,
      description: rootDescription(spec, name, version, digest, notEnforced),
      billingCode: `awp:${name}@${version}`,
      manifestYaml: source,
      steps,
      notEnforced,
      notes,
    },
  };
}

export function orderSteps(steps: AwpPlannedStep[]): AwpPlannedStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const ordered: AwpPlannedStep[] = [];
  const visited = new Set<string>();
  const visit = (step: AwpPlannedStep) => {
    if (visited.has(step.id)) return;
    visited.add(step.id);
    for (const dependency of step.dependsOn) {
      const next = byId.get(dependency);
      if (next) visit(next);
    }
    ordered.push(step);
  };
  steps.forEach(visit);
  return ordered;
}
