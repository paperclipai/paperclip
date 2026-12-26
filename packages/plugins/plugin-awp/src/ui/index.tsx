import { usePluginAction, usePluginData, type PluginDetailTabProps, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import { useRef, useState } from "react";
import { STARTER_MANIFEST } from "./starter.js";

type Diagnostic = { severity: "error" | "warning"; code: string; path: string; message: string; line?: number };

type PlannedStep = {
  id: string;
  type: string;
  executor: "agent" | "human" | "operator";
  dependsOn: string[];
  awpAgentId: string | null;
  assigneeAgentName: string | null;
  notes: string[];
};

type PlanResult = {
  valid: boolean;
  diagnostics: Diagnostic[];
  plan: null | { title: string; digest: string; steps: PlannedStep[]; notEnforced: string[]; notes: string[] };
  rootIssueId?: string | null;
  steps?: Array<{ stepId: string }>;
  failed?: { stepId: string | null; message: string } | null;
};

type ExportResult = { yaml: string; valid: boolean; diagnostics: Diagnostic[]; notes: string[] };

type IssueOrigin = { kind: "none" } | { kind: "workflow"; digest: string | null } | { kind: "step"; stepId: string | null; rootIssueId: string | null };

const layout = "grid max-w-4xl gap-4 text-label text-foreground";
const editor = "min-h-80 w-full rounded-md border border-border bg-background p-2 font-mono text-label text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const button = "inline-flex h-8 items-center justify-center rounded-md border border-foreground/20 bg-foreground px-3 text-label font-label text-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const cell = "border-b border-border px-2 py-1 text-left align-top";
const field = "grid gap-1";
const fieldLabel = "font-label";

const EXECUTOR_LABEL = { agent: "Paperclip agent", human: "Human", operator: "No executor (runs without a model)" };

function DiagnosticList({ diagnostics }: { diagnostics: Diagnostic[] }) {
  if (diagnostics.length === 0) return null;
  return (
    <ul aria-label="Validation results" className="m-0 list-disc pl-4">
      {diagnostics.map((entry, index) => (
        <li key={index}>
          <strong>{entry.severity}</strong> <code>{entry.code}</code> {entry.line ? `line ${entry.line}: ` : ""}{entry.message} {entry.path ? <code>{entry.path}</code> : null}
        </li>
      ))}
    </ul>
  );
}

function StepTable({ steps }: { steps: PlannedStep[] }) {
  return (
    <table className="w-full border-collapse">
      <caption className="pb-1 text-left font-label">Tasks that the import creates</caption>
      <thead>
        <tr>
          <th scope="col" className={cell}>Step</th>
          <th scope="col" className={cell}>Type</th>
          <th scope="col" className={cell}>After</th>
          <th scope="col" className={cell}>Executor</th>
          <th scope="col" className={cell}>Notes</th>
        </tr>
      </thead>
      <tbody>
        {steps.map((step) => (
          <tr key={step.id}>
            <td className={cell}><code>{step.id}</code></td>
            <td className={cell}>{step.type}</td>
            <td className={cell}>{step.dependsOn.join(", ") || "-"}</td>
            <td className={cell}>{step.executor === "agent" && step.assigneeAgentName ? step.assigneeAgentName : EXECUTOR_LABEL[step.executor]}</td>
            <td className={cell}>{step.notes.join(" ") || "-"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function AwpPage({ context }: PluginPageProps) {
  const [manifest, setManifest] = useState(STARTER_MANIFEST);
  const [result, setResult] = useState<PlanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const latestManifest = useRef(manifest);
  const plan = usePluginAction("plan");
  const importWorkflow = usePluginAction("import");

  async function run(action: (params: Record<string, unknown>) => Promise<unknown>, extra: Record<string, unknown> = {}) {
    if (!context.companyId) return;
    setBusy(true);
    setError(null);
    try {
      const source = manifest;
      const response = await action({ companyId: context.companyId, projectId: context.projectId, manifest: source, ...extra }) as PlanResult;
      if (latestManifest.current === source) setResult(response);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!context.companyId) return <div>Select a company to import an AWP workflow.</div>;

  return (
    <div className={layout}>
      <div>
        <h1 className="m-0 text-lg font-label">AWP Workflows</h1>
        <p className="m-0 mt-1 text-muted-foreground">
          Paste an Agentic Workflow Protocol manifest. Each step becomes a task. A step task is blocked by the tasks of the steps it depends on.
        </p>
      </div>
      <label className={field}>
        <span className={fieldLabel}>Manifest (YAML)</span>
        <textarea className={editor} spellCheck={false} value={manifest} readOnly={busy} onChange={(event) => { latestManifest.current = event.target.value; setManifest(event.target.value); setResult(null); }} />
      </label>
      <div className="flex gap-2">
        <button type="button" className={button} disabled={busy} onClick={() => run(plan)}>Check and preview</button>
        <button type="button" className={button} disabled={busy || !result?.valid || Boolean(result?.rootIssueId)} onClick={() => run(importWorkflow)}>Create tasks</button>
        {result?.failed && result.rootIssueId ? (
          <button type="button" className={button} disabled={busy} onClick={() => run(importWorkflow, { rootIssueId: result.rootIssueId })}>Create the remaining tasks</button>
        ) : null}
      </div>
      <div role="status" aria-live="polite" className="grid gap-3">
        {error ? <div>Error: {error}</div> : null}
        {result && !result.valid ? <strong>The manifest is not valid. Nothing was created.</strong> : null}
        {result ? <DiagnosticList diagnostics={result.diagnostics} /> : null}
        {result?.plan ? (
          <>
            <div>
              <strong>{result.plan.title}</strong> <code>{result.plan.digest}</code>
            </div>
            <StepTable steps={result.plan.steps} />
            {result.plan.notEnforced.length > 0 ? (
              <div>The manifest declares {result.plan.notEnforced.join(", ")}. The import records them. It does not enforce them.</div>
            ) : null}
            {result.plan.notes.map((note, index) => <div key={index}>{note}</div>)}
          </>
        ) : null}
        {result?.rootIssueId && !result.failed ? <strong>Created the workflow task {result.rootIssueId} with {result.steps?.length ?? 0} step tasks.</strong> : null}
        {result?.rootIssueId && result.failed ? (
          <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2">
            The import stopped{result.failed.stepId ? <> at step <code>{result.failed.stepId}</code></> : null}: {result.failed.message} The workflow task {result.rootIssueId} has {result.steps?.length ?? 0} step tasks. Correct the cause, then create the remaining tasks. Existing tasks are not created again.
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function AwpIssuePanel({ context }: PluginDetailTabProps) {
  const { data } = usePluginData<IssueOrigin>("issue-origin", { companyId: context.companyId, issueId: context.entityId });
  const exportIssue = usePluginAction("export");
  const [exported, setExported] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runExport() {
    setError(null);
    try {
      setExported(await exportIssue({ companyId: context.companyId, issueId: context.entityId }) as ExportResult);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className={layout}>
      {data?.kind === "workflow" ? <div>This task is an imported AWP workflow. Manifest digest: <code>{data.digest}</code>. The manifest is the document <code>awp-manifest</code>.</div> : null}
      {data?.kind === "step" ? <div>This task is step <code>{data.stepId}</code> of an imported AWP workflow.</div> : null}
      <div>
        <button type="button" className={button} onClick={runExport}>Export subtasks as AWP manifest</button>
      </div>
      <div role="status" aria-live="polite" className="grid gap-2">
        {error ? <div>Error: {error}</div> : null}
        {exported ? (
          <>
            <label className={field}>
              <span className={fieldLabel}>{exported.valid ? "Valid AWP manifest" : "The manifest needs changes"}</span>
              <textarea className={editor} readOnly value={exported.yaml} />
            </label>
            <DiagnosticList diagnostics={exported.diagnostics} />
            {exported.notes.map((note, index) => <div key={index}>{note}</div>)}
          </>
        ) : null}
      </div>
    </div>
  );
}
