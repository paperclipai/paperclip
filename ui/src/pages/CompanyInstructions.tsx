import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Loader2 } from "lucide-react";
import { SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToastActions } from "@/context/ToastContext";
import {
  companyInstructionsApi,
  type CompanyInstructions as CompanyInstructionsData,
  type UpdateCompanyInstructions,
} from "@/api/companyInstructions";

const READ_ORDER = ["System prompt", "Company instructions", "the agent’s own instructions", "the task"];

function savedLabel(iso: string | null) {
  if (!iso) return "Not set yet";
  const date = new Date(iso);
  return `Saved ${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

export interface CompanyInstructionsViewProps {
  data: CompanyInstructionsData;
  saving?: boolean;
  onSave: (input: UpdateCompanyInstructions) => void;
}

/** The page body, kept free of data fetching so Storybook can render it. */
export function CompanyInstructionsView({ data, saving = false, onSave }: CompanyInstructionsViewProps) {
  const [draft, setDraft] = useState(data.instructions);
  const [showPrompt, setShowPrompt] = useState(false);
  useEffect(() => setDraft(data.instructions), [data.instructions]);
  const clean = draft.trim() === data.instructions.trim();
  const tooLong = draft.length > data.maxChars;

  return (
    <SettingsPage>
      <SettingsPageHeader title="Instructions" />
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-lg font-medium">Instructions for every agent</h2>
          <p className="text-sm text-muted-foreground">
            Write it once here and every agent in this company follows it, on every run.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-compact">
          <span className="text-muted-foreground">Every run reads, in order:</span>
          {READ_ORDER.map((step, i) => (
            <span key={step} className="flex items-center gap-2 text-muted-foreground">
              {i > 0 && <ArrowRight className="h-3 w-3" aria-hidden />}
              <span
                className={
                  i === 1
                    ? "rounded-md border border-foreground/40 px-2 py-1 text-foreground"
                    : "rounded-md border border-border px-2 py-1 text-foreground"
                }
              >
                {step}
              </span>
            </span>
          ))}
        </div>
      </div>

      <SettingsGroup>
        <div className="flex items-center gap-3 px-5 pt-4">
          <h2 className="flex-1 text-(length:--sz-15px) font-medium">Company instructions</h2>
          <Button variant="ghost" size="sm" className="text-compact" disabled={clean || saving} onClick={() => setDraft(data.instructions)}>
            Revert
          </Button>
          <Button variant="outline" size="sm" className="text-compact" disabled={clean || saving || tooLong} onClick={() => onSave({ instructions: draft })}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Save
          </Button>
        </div>
        <div className="px-5 pb-3 pt-4">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={10}
            spellCheck={false}
            aria-label="Company instructions"
            placeholder={"# How we work\n\n- Run the typecheck, lint and tests before you open a pull request.\n- Write in plain words: what you did, what you need, what you didn't check."}
            className="w-full resize-y rounded-lg border-l-2 border-(--rf-held) bg-muted/60 p-4 font-mono text-compact leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring/30"
          />
        </div>
        <div className="flex items-center gap-3 px-5 pb-4 text-compact text-muted-foreground">
          <span className="flex-1">
            Agents read this before their own instructions. Each agent’s own instructions and Slite page stay as they are.
          </span>
          <span className={tooLong ? "text-destructive" : undefined}>
            {draft.length.toLocaleString()} / {data.maxChars.toLocaleString()}
          </span>
        </div>

        <SettingsRow
          label="ADHD mode"
          description="Agents write to you in two lines or fewer, the ask first."
          className="border-t border-b-0"
        >
          <ToggleSwitch
            checked={data.adhdMode}
            disabled={saving}
            onCheckedChange={(adhdMode) => onSave({ adhdMode })}
            aria-label="ADHD mode"
          />
        </SettingsRow>
        {data.adhdMode && (
          <div className="flex flex-col gap-1.5 px-5 pb-5">
            <span className="text-compact text-muted-foreground">Added to every agent’s prompt, after the system prompt:</span>
            {data.adhdRules.map((rule, i) => (
              <span key={rule} className="flex gap-2 font-mono text-compact leading-relaxed text-muted-foreground">
                <span className="text-muted-foreground/70">{i + 1}.</span>
                {rule}
              </span>
            ))}
            <span className="pt-1 text-xs text-muted-foreground/80">Based on i-have-adhd (ayghri/i-have-adhd on skills.sh).</span>
          </div>
        )}
        <div className="border-t border-border px-5 py-3 text-xs text-muted-foreground">{savedLabel(data.updatedAt)}</div>
      </SettingsGroup>

      <SettingsGroup>
        <div className="flex items-center gap-3 px-5 pt-4">
          <h2 className="flex-1 text-(length:--sz-15px) font-medium">System prompt</h2>
          <Button variant="ghost" size="sm" className="text-compact" onClick={() => setShowPrompt((value) => !value)}>
            {showPrompt ? "Hide" : "Show"}
          </Button>
        </div>
        <p className="px-5 pb-5 pt-2 text-compact leading-normal text-muted-foreground">
          Paperclip’s own prompt: what it tells every agent on every run, before the instructions above. It carries the task
          protocol, so it’s read-only here.
        </p>
        {showPrompt && (
          <pre className="mx-5 mb-5 max-h-120 overflow-auto whitespace-pre-wrap rounded-lg bg-muted/60 p-4 font-mono text-xs leading-relaxed text-muted-foreground">
            {data.systemPrompt.text}
          </pre>
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}

export function CompanyInstructions() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const queryKey = ["company-instructions", selectedCompanyId] as const;

  useEffect(() => {
    setBreadcrumbs([{ label: "Settings", href: "/company/settings" }, { label: "Instructions" }]);
  }, [setBreadcrumbs]);

  const query = useQuery({
    queryKey,
    queryFn: () => companyInstructionsApi.get(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const mutation = useMutation({
    mutationFn: (input: UpdateCompanyInstructions) => companyInstructionsApi.update(selectedCompanyId!, input),
    onSuccess: (next, input) => {
      queryClient.setQueryData(queryKey, next);
      pushToast({
        title: input.adhdMode === undefined ? "Instructions saved" : `ADHD mode ${next.adhdMode ? "on" : "off"}`,
        body: "Agents pick this up on their next run.",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({ title: "Couldn’t save", body: error instanceof Error ? error.message : String(error), tone: "error" });
    },
  });

  if (query.isLoading || !query.data) {
    return (
      <SettingsPage>
        <SettingsPageHeader title="Instructions" />
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {query.error ? "Couldn’t load instructions." : <><Loader2 className="h-4 w-4 animate-spin" /> Loading…</>}
        </div>
      </SettingsPage>
    );
  }

  return <CompanyInstructionsView data={query.data} saving={mutation.isPending} onSave={(input) => mutation.mutate(input)} />;
}
