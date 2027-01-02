import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Shield, SlidersHorizontal } from "lucide-react";
import {
  GITHUB_ADDITIONAL_TOOLSETS,
  readGitHubToolsetSelection,
  type GitHubToolsetSelection,
  type ToolCatalogRefreshResult,
  type ToolConnection,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { toolsApi } from "@/api/tools";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { RadioCardGroup } from "@/components/ui/radio-card";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

const modes = [
  { value: "basic", title: "Basic", description: "GitHub’s default tools plus Actions." },
  { value: "custom", title: "Custom", description: "Basic plus the toolsets you select." },
  { value: "all", title: "All toolsets", description: "Discover every toolset GitHub makes available." },
].map((mode) => ({ ...mode, accessibleLabel: mode.title }));

const toolsetNames: Record<string, { title: string; description?: string }> = {
  security_advisories: { title: "Security advisories", description: "Repository and global advisories" },
  code_security: { title: "Code scanning", description: "Code scanning alerts and analyses" },
  dependabot: { title: "Dependabot", description: "Dependency alerts" },
  secret_protection: { title: "Secret protection", description: "Secret scanning alerts" },
  projects: { title: "Projects", description: "Project items and fields" },
  discussions: { title: "Discussions", description: "Repository and organization discussions" },
  git: { title: "Git" },
  gists: { title: "Gists" },
  copilot: { title: "Copilot" },
  copilot_automations: { title: "Copilot automations" },
  copilot_issue_intents: { title: "Copilot task intents" },
  copilot_spaces: { title: "Copilot Spaces" },
  github_support_docs_search: { title: "GitHub support docs" },
  notifications: { title: "Notifications" },
  orgs: { title: "Organizations" },
  stargazers: { title: "Stargazers" },
};

const orderedToolsets = ["security_advisories", ...GITHUB_ADDITIONAL_TOOLSETS.filter((id) => id !== "security_advisories")] as const;

function toolsetName(id: string) {
  return toolsetNames[id]?.title ?? id.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
}

export function gitHubToolsetsSummary(config: ToolConnection["config"]) {
  const selection = readGitHubToolsetSelection(config?.githubToolsets);
  if (selection.mode === "basic") return "Basic";
  if (selection.mode === "all") return "All toolsets";
  return ["Custom", ...selection.additionalToolsets.map(toolsetName)].join(" · ");
}

export function GitHubToolsetsControl({
  connection,
  appName,
  disabled,
  onSaved,
}: {
  connection: ToolConnection;
  appName: string;
  disabled: boolean;
  onSaved: (result: ToolCatalogRefreshResult) => void;
}) {
  const [draft, setDraft] = useState<GitHubToolsetSelection | null>(null);
  const save = useMutation({
    mutationFn: (selection: GitHubToolsetSelection) => toolsApi.updateGitHubToolsets(connection.id, selection),
    onSuccess: (result) => {
      setDraft(null);
      onSaved(result);
    },
  });

  return (
    <Dialog open={draft !== null} onOpenChange={(open) => {
      if (open) {
        save.reset();
        setDraft(readGitHubToolsetSelection(connection.config?.githubToolsets));
      } else if (!save.isPending) {
        setDraft(null);
      }
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled}>
          <SlidersHorizontal aria-hidden />
          Manage toolsets
        </Button>
      </DialogTrigger>
        {draft !== null ? (
          <DialogContent className={cn(ANALYTICS_MASK_CLASS, "max-h-(--sz-85vh) overflow-y-auto sm:max-w-2xl")} showCloseButton={!save.isPending}>
            <DialogHeader className="text-left">
              <DialogTitle className="flex items-center gap-2">
                <SlidersHorizontal aria-hidden className="size-4 text-muted-foreground" />
                GitHub toolsets
              </DialogTitle>
              <DialogDescription>Choose which actions to discover on the {appName} connection.</DialogDescription>
            </DialogHeader>
            <RadioCardGroup
              ariaLabel="Toolset selection"
              className="sm:grid-cols-3"
              value={draft.mode}
              disabled={save.isPending}
              options={modes}
              onValueChange={(value) => setDraft({ ...draft, mode: value as GitHubToolsetSelection["mode"] })}
            />
            {draft.mode === "custom" ? (
              <fieldset className="space-y-2" disabled={save.isPending}>
                <legend className="text-label font-semibold">Additional toolsets</legend>
                <div className="grid max-h-72 grid-cols-1 gap-2 overflow-y-auto p-1 sm:grid-cols-2">
                  {orderedToolsets.map((id) => {
                    const checked = draft.additionalToolsets.includes(id);
                    const title = toolsetName(id);
                    return (
                      <label
                        key={id}
                        className={cn(
                          "flex cursor-pointer items-start gap-2 rounded-md border border-input px-3 py-2 hover:bg-muted",
                          checked && "bg-selected",
                        )}
                      >
                        <Checkbox
                          aria-label={title}
                          checked={checked}
                          disabled={save.isPending}
                          className="mt-0.5"
                          onCheckedChange={(next) => setDraft({
                            ...draft,
                            additionalToolsets: next === true
                              ? [...draft.additionalToolsets, id]
                              : draft.additionalToolsets.filter((item) => item !== id),
                          })}
                        />
                        <span>
                          <span className="block text-label font-label">{title}</span>
                          {toolsetNames[id]?.description ? (
                            <span className="block text-xs text-muted-foreground">{toolsetNames[id].description}</span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}
            <div className="flex items-start gap-2 rounded-md bg-info-surface px-3 py-2.5 text-label">
              <Shield aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
              <div>
                <p className="font-semibold">New actions start Off</p>
                <p className="text-muted-foreground">After discovery, review which actions agents can use.</p>
              </div>
            </div>
            {save.error ? (
              <div role="alert"><InlineBanner tone="danger" compact>{describeError(save.error).body}</InlineBanner></div>
            ) : null}
            <DialogFooter className="flex-row items-center justify-between border-t pt-4 sm:justify-between">
              <Button type="button" size="sm" variant="ghost" disabled={save.isPending} onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={save.isPending || (draft.mode === "custom" && draft.additionalToolsets.length === 0)}
                onClick={() => save.mutate(draft.mode === "custom" ? draft : { ...draft, additionalToolsets: [] })}
              >
                {save.isPending ? <Loader2 aria-hidden className="animate-spin" /> : null}
                {save.isPending ? "Discovering actions…" : save.error ? "Retry discovery" : "Save and discover"}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
    </Dialog>
  );
}
