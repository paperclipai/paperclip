import { usePluginAction, usePluginData, type PluginDetailTabProps, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import { useState } from "react";
import type React from "react";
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
};

type ExportResult = { yaml: string; valid: boolean; diagnostics: Diagnostic[]; notes: string[] };

type IssueOrigin = { kind: "none" } | { kind: "workflow"; digest: string | null } | { kind: "step"; stepId: string | null; rootIssueId: string | null };

const layout = { display: "grid", gap: 16, fontSize: 13, lineHeight: 1.5, maxWidth: 960 } satisfies React.CSSProperties;
const editor = { width: "100%", minHeight: 320, fontFamily: "ui-monospace, monospace", fontSize: 12, padding: 10, borderRadius: 6, border: "1px solid #6b7280", boxSizing: "border-box" } satisfies React.CSSProperties;
const button = { border: "1px solid #1f2937", background: "#111827", color: "#fff", borderRadius: 6, padding: "6px 12px", font: "inherit", cursor: "pointer" } satisfies React.CSSProperties;
const cell = { textAlign: "left", padding: "4px 8px", borderBottom: "1px solid #d1d5db", verticalAlign: "top" } satisfies React.CSSProperties;

const EXECUTOR_LABEL = { agent: "Paperclip agent", human: "Human", operator: "No executor (runs without a model)" };

function DiagnosticList({ diagnostics }: { diagnostics: Diagnostic[] }) {
  if (diagnostics.length === 0) return null;
  return (
    <ul aria-label="Validation results" style={{ margin: 0, paddingLeft: 18 }}>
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
    <table style={{ borderCollapse: "collapse", width: "100%" }}>
      <caption style={{ textAlign: "left", fontWeight: 600, paddingBottom: 4 }}>Issues that the import creates</caption>
      <thead>
        <tr>
          <th scope="col" style={cell}>Step</th>
          <th scope="col" style={cell}>Type</th>
          <th scope="col" style={cell}>After</th>
          <th scope="col" style={cell}>Executor</th>
          <th scope="col" style={cell}>Notes</th>
        </tr>
      </thead>
      <tbody>
        {steps.map((step) => (
          <tr key={step.id}>
            <td style={cell}><code>{step.id}</code></td>
            <td style={cell}>{step.type}</td>
            <td style={cell}>{step.dependsOn.join(", ") || "-"}</td>
            <td style={cell}>{step.executor === "agent" && step.assigneeAgentName ? step.assigneeAgentName : EXECUTOR_LABEL[step.executor]}</td>
            <td style={cell}>{step.notes.join(" ") || "-"}</td>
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
  const plan = usePluginAction("plan");
  const importWorkflow = usePluginAction("import");

  async function run(action: (params: Record<string, unknown>) => Promise<unknown>) {
    if (!context.companyId) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await action({ companyId: context.companyId, projectId: context.projectId, actorUserId: context.userId, manifest }) as PlanResult);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!context.companyId) return <div>Select a company to import an AWP workflow.</div>;

  return (
    <div style={layout}>
      <div>
        <h1 style={{ fontSize: 18, margin: 0 }}>AWP Workflows</h1>
        <p style={{ margin: "4px 0 0" }}>
          Paste an Agentic Workflow Protocol manifest. Each step becomes an issue. A step issue is blocked by the issues of the steps it depends on.
        </p>
      </div>
      <label style={{ display: "grid", gap: 4 }}>
        <span style={{ fontWeight: 600 }}>Manifest (YAML)</span>
        <textarea style={editor} spellCheck={false} value={manifest} onChange={(event) => { setManifest(event.target.value); setResult(null); }} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" style={button} disabled={busy} onClick={() => run(plan)}>Check and preview</button>
        <button type="button" style={button} disabled={busy || !result?.valid || Boolean(result?.rootIssueId)} onClick={() => run(importWorkflow)}>Create issues</button>
      </div>
      <div role="status" aria-live="polite" style={{ display: "grid", gap: 12 }}>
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
        {result?.rootIssueId ? <strong>Created the workflow issue {result.rootIssueId} with {result.plan?.steps.length ?? 0} step issues.</strong> : null}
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
    <div style={layout}>
      {data?.kind === "workflow" ? <div>This issue is an imported AWP workflow. Manifest digest: <code>{data.digest}</code>. The manifest is the document <code>awp-manifest</code>.</div> : null}
      {data?.kind === "step" ? <div>This issue is step <code>{data.stepId}</code> of an imported AWP workflow.</div> : null}
      <div>
        <button type="button" style={button} onClick={runExport}>Export sub-issues as AWP manifest</button>
      </div>
      <div role="status" aria-live="polite" style={{ display: "grid", gap: 8 }}>
        {error ? <div>Error: {error}</div> : null}
        {exported ? (
          <>
            <label style={{ display: "grid", gap: 4 }}>
              <span style={{ fontWeight: 600 }}>{exported.valid ? "Valid AWP manifest" : "The manifest needs changes"}</span>
              <textarea style={editor} readOnly value={exported.yaml} />
            </label>
            <DiagnosticList diagnostics={exported.diagnostics} />
            {exported.notes.map((note, index) => <div key={index}>{note}</div>)}
          </>
        ) : null}
      </div>
    </div>
  );
}
