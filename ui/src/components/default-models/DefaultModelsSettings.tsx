import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import {
  CURRENT_AGENT_MODELS,
  type CompanyDefaultModel,
  type CompanyDefaultModelsView,
  type DefaultModelCategory,
  type DefaultModelConnectionChoice,
  type UpdateCompanyDefaultModel,
} from "@paperclipai/shared";
import { defaultModelsApi } from "@/api/default-models";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

const ROWS: Record<DefaultModelCategory, { title: string; hint: string }> = {
  everyday: { title: "Everyday agents", hint: "New agents and hires start here." },
  light: { title: "Light jobs", hint: "Built-in helpers like the Summarizer, and small background jobs." },
};

const modelLabel = (id: string) => CURRENT_AGENT_MODELS.find((model) => model.id === id)?.label ?? id;
const choiceKey = (choice: { connectionId: string | null; grantId: string | null }) =>
  choice.connectionId && choice.grantId ? `${choice.connectionId}:${choice.grantId}` : "";

function DefaultModelRow({ row, connections, agents, canManage, saving, onSave }: {
  row: CompanyDefaultModel;
  connections: DefaultModelConnectionChoice[];
  agents: CompanyDefaultModelsView["agents"];
  canManage: boolean;
  saving: boolean;
  onSave: (value: UpdateCompanyDefaultModel) => void;
}) {
  const [connection, setConnection] = useState(choiceKey(row));
  const [model, setModel] = useState(row.model);
  useEffect(() => { setConnection(choiceKey(row)); setModel(row.model); }, [row.connectionId, row.grantId, row.model]);
  const selected = connections.find((candidate) => choiceKey(candidate) === connection);
  const models = selected?.models ?? [];
  useEffect(() => {
    if (selected && !selected.models.includes(model)) setModel(selected.models[0] ?? "");
  }, [selected, model]);
  const users = agents.filter((agent) => agent.category === row.category);
  const dirty = connection !== choiceKey(row) || model !== row.model;
  const id = `default-model-${row.category}`;
  return (
    <li className="space-y-2 px-3 py-3" aria-labelledby={`${id}-title`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 id={`${id}-title`} className="text-sm font-medium text-foreground">{ROWS[row.category].title}</h3>
        <p className="text-xs text-muted-foreground">{ROWS[row.category].hint}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor={`${id}-connection`}>{ROWS[row.category].title} connection</label>
        <select
          id={`${id}-connection`}
          className={cn("h-8 min-w-48 flex-1 rounded-md border border-border bg-background px-2 text-sm", ANALYTICS_MASK_CLASS)}
          value={connection}
          disabled={!canManage || saving}
          onChange={(event) => setConnection(event.target.value)}
        >
          <option value="">Choose a connection</option>
          {connections.map((candidate) => (
            <option key={choiceKey(candidate)} value={choiceKey(candidate)} disabled={candidate.status !== "connected"}>
              {candidate.name}{candidate.status === "connected" ? "" : " (needs attention)"}
            </option>
          ))}
        </select>
        <label className="sr-only" htmlFor={`${id}-model`}>{ROWS[row.category].title} model</label>
        <select
          id={`${id}-model`}
          className="h-8 min-w-40 rounded-md border border-border bg-background px-2 text-sm"
          value={selected ? model : row.model}
          disabled={!canManage || saving || !selected}
          onChange={(event) => setModel(event.target.value)}
        >
          {(selected ? models : [row.model]).map((candidate) => (
            <option key={candidate} value={candidate}>{modelLabel(candidate)}</option>
          ))}
        </select>
        {canManage ? (
          <Button
            size="sm"
            disabled={!dirty || !selected || !model || saving}
            onClick={() => selected && onSave({ category: row.category, connectionId: selected.connectionId, grantId: selected.grantId, model })}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        ) : null}
      </div>
      {!row.configured ? (
        <p className="text-xs text-muted-foreground">Not set yet. Until you pick a connection, new agents use {modelLabel(row.model)} on their usual account.</p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {users.length === 0 ? "No agents use this yet." : (
          <>Used by {users.map((agent, index) => (
            <span key={agent.id}>
              {index > 0 ? ", " : ""}
              <Link to={`/agents/${agent.id}`} className={cn("text-foreground hover:underline", ANALYTICS_MASK_CLASS)}>{agent.name}</Link>
            </span>
          ))}</>
        )}
      </p>
    </li>
  );
}

export function DefaultModelsSettingsView({ view, savingCategory, error, onSave }: {
  view: CompanyDefaultModelsView;
  savingCategory?: DefaultModelCategory | null;
  error?: string | null;
  onSave: (value: UpdateCompanyDefaultModel) => void;
}) {
  const outdated = view.agents.filter((agent) => agent.outdated);
  return (
    <section id="default-models" aria-labelledby="default-models-title" className="space-y-3">
      <div className="space-y-1">
        <h2 id="default-models-title" className="text-sm font-medium">Default models</h2>
        <p className="text-xs text-muted-foreground">
          What new agents run on, so small jobs don't land on a big model. Existing agents keep their model. Only current models are offered.
        </p>
      </div>
      {view.canManage && view.connections.length === 0 ? (
        <p className="text-sm text-muted-foreground">Connect a shared OpenAI or Claude account below to choose defaults.</p>
      ) : null}
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
        {view.defaults.map((row) => (
          <DefaultModelRow
            key={row.category}
            row={row}
            connections={view.connections}
            agents={view.agents}
            canManage={view.canManage}
            saving={savingCategory === row.category}
            onSave={onSave}
          />
        ))}
      </ul>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {outdated.length > 0 ? (
        <div role="status" className="flex gap-2 rounded-lg border border-(--rf-held)/30 bg-(--rf-held-bg) px-3 py-2 text-xs text-foreground">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-(--rf-held)" aria-hidden="true" />
          <p>
            <span className="font-medium">Outdated models.</span>{" "}
            {outdated.map((agent, index) => (
              <span key={agent.id}>
                {index > 0 ? ", " : ""}
                <Link to={`/agents/${agent.id}/configuration`} className={cn("hover:underline", ANALYTICS_MASK_CLASS)}>{agent.name}</Link>
                <span className="text-muted-foreground"> ({agent.model})</span>
              </span>
            ))}
            {" "}still {outdated.length === 1 ? "runs" : "run"} an older model. Move {outdated.length === 1 ? "it" : "them"} to a current one.
          </p>
        </div>
      ) : null}
    </section>
  );
}

export function DefaultModelsSettings({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["default-models", companyId], queryFn: () => defaultModelsApi.get(companyId) });
  const view = useQueryView(query);
  const save = useMutation({
    mutationFn: (value: UpdateCompanyDefaultModel) => defaultModelsApi.update(companyId, value),
    onSuccess: () => client.invalidateQueries({ queryKey: ["default-models", companyId] }),
  });
  if (query.isPending) return <p role="status" className="text-sm text-muted-foreground">Loading default models…</p>;
  if (view.kind === "error" || !query.data) {
    return <QueryErrorState size="inline" error={query.error} action="load default models" onRetry={view.retry} retrying={view.isFetching} />;
  }
  return (
    <DefaultModelsSettingsView
      view={query.data}
      savingCategory={save.isPending ? save.variables?.category ?? null : null}
      error={save.error ? describeError(save.error).body : null}
      onSave={(value) => save.mutate(value)}
    />
  );
}
