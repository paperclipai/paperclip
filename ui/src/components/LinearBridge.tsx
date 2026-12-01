import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Link2, RefreshCw, TriangleAlert, Unlink } from "lucide-react";
import type { LinearBridgeSyncSummary, LinearIssueRef, LinearProjectLink, LinearProjectOption } from "@paperclipai/shared";
import { linearBridgeApi } from "../api/linearBridge";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/**
 * Linear project bridge UI: the ORG id chip on a linked task, the "Linked to
 * Linear" line on the project page, and the link settings in Configuration.
 * The presentational pieces take plain props so Storybook can show them.
 */

function errorText(err: unknown) {
  return err instanceof Error ? err.message : "Something went wrong";
}

export function LinearIssueChip({ identifier, url, className }: { identifier: string; url: string; className?: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      data-testid="linear-issue-chip"
      title={`Open ${identifier} in Linear`}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border border-(--rf-hairline-strong) bg-(--rf-raised) px-1.5 py-0.5",
        "font-mono text-(length:--text-nano) leading-tight text-(--rf-ink-2) hover:bg-(--rf-hover) sm:text-(length:--text-micro)",
        className,
      )}
    >
      {identifier}
      <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
    </a>
  );
}

export function LinearIssueChipForIssue({ companyId, issueId, className }: { companyId: string; issueId: string; className?: string }) {
  const { data } = useQuery({
    queryKey: queryKeys.linearBridge.issueRef(companyId, issueId),
    queryFn: () => linearBridgeApi.issueRef(companyId, issueId),
    staleTime: 60_000,
  });
  const ref: LinearIssueRef | null | undefined = data?.ref;
  return ref ? <LinearIssueChip identifier={ref.identifier} url={ref.url} className={className} /> : null;
}

export function summaryLine(summary: LinearBridgeSyncSummary): string {
  const verb = summary.dryRun ? "Would" : "";
  const parts: string[] = [];
  const add = (n: number, one: string, many: string) => {
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  if (summary.dryRun) {
    parts.push(`create ${summary.create} task${summary.create === 1 ? "" : "s"}`);
    parts.push(`match ${summary.match} existing`);
    parts.push(`update ${summary.update}`);
    if (summary.createInLinear) parts.push(`create ${summary.createInLinear} in Linear`);
    if (summary.skipped) parts.push(`skip ${summary.skipped} closed`);
    return `${verb} ${parts.join(", ")}.`;
  }
  add(summary.create, "new task", "new tasks");
  add(summary.match, "matched task", "matched tasks");
  add(summary.update, "updated", "updated");
  add(summary.createInLinear, "new Linear issue", "new Linear issues");
  add(summary.commentsFromLinear + summary.commentsToLinear, "comment", "comments");
  add(summary.conflicts, "conflict (Linear won)", "conflicts (Linear won)");
  return parts.length ? `${parts.join(", ")}.` : "Nothing changed.";
}

function SyncErrors({ errors }: { errors: string[] }) {
  if (!errors.length) return null;
  const shown = errors.slice(0, 3);
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-(--rf-failed)/30 bg-(--rf-failed-bg) px-3 py-2 text-sm text-(--rf-failed)"
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-0.5">
        {shown.map((e) => (
          <p key={e} className="break-words">{e}</p>
        ))}
        {errors.length > shown.length ? <p>{errors.length - shown.length} more</p> : null}
      </div>
    </div>
  );
}

function LinkedName({ link }: { link: LinearProjectLink }) {
  return link.linearProjectUrl ? (
    <a
      href={link.linearProjectUrl}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-4 hover:underline"
    >
      {link.linearProjectName}
      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  ) : (
    <span className="font-medium text-foreground">{link.linearProjectName}</span>
  );
}

export function LinearProjectStatusBar({
  link,
  syncing = false,
  onSyncNow,
  result,
  syncError,
}: {
  link: LinearProjectLink;
  syncing?: boolean;
  onSyncNow?: () => void;
  result?: LinearBridgeSyncSummary | null;
  syncError?: string | null;
}) {
  const errors = syncError ? [syncError] : link.lastSyncErrors;
  return (
    <div data-testid="linear-project-status" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Link2 className="h-4 w-4" aria-hidden="true" />
          Linked to Linear: <LinkedName link={link} />
        </span>
        <span aria-hidden="true">·</span>
        <span>{link.lastSyncAt ? `Synced ${timeAgo(link.lastSyncAt)}` : "Not synced yet"}</span>
        {onSyncNow ? (
          <Button variant="outline" size="xs" onClick={onSyncNow} disabled={syncing}>
            <RefreshCw className={cn(syncing && "animate-spin")} aria-hidden="true" />
            {syncing ? "Syncing…" : "Sync now"}
          </Button>
        ) : null}
        {result && !syncing ? <span className="text-foreground">{summaryLine(result)}</span> : null}
      </div>
      <SyncErrors errors={errors} />
    </div>
  );
}

export function LinearProjectSettingsPanel({
  link,
  options,
  optionsLoading = false,
  busy = false,
  error,
  dryRun,
  onLink,
  onLoadOptions,
  onDryRun,
  onSyncNow,
  onUnlink,
}: {
  link: LinearProjectLink | null;
  options?: LinearProjectOption[] | null;
  optionsLoading?: boolean;
  busy?: boolean;
  error?: string | null;
  dryRun?: LinearBridgeSyncSummary | null;
  onLink?: (input: { linearProject: string; linearTeamId?: string }) => void;
  onLoadOptions?: () => void;
  onDryRun?: () => void;
  onSyncNow?: () => void;
  onUnlink?: () => void;
}) {
  const [url, setUrl] = useState("");
  const [picked, setPicked] = useState("");
  const pickedOption = options?.find((o) => o.id === picked);
  const [teamId, setTeamId] = useState("");

  return (
    <section data-testid="linear-project-settings" className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-foreground">Linear</h3>
        <p className="text-sm text-muted-foreground">
          Link this project to one Linear project. Linear stays the record: its issues become tasks here, and status,
          comments, title and description edits made here go back to Linear.
        </p>
      </div>

      {link ? (
        <>
          <LinearProjectStatusBar link={link} />
          <p className="text-sm text-muted-foreground">
            Team {link.linearTeamKey}. New tasks you create in this project become {link.linearTeamKey} issues.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={onDryRun} disabled={busy}>Dry run</Button>
            <Button variant="outline" size="sm" onClick={onSyncNow} disabled={busy}>
              <RefreshCw aria-hidden="true" />
              Sync now
            </Button>
            <Button variant="ghost" size="sm" onClick={onUnlink} disabled={busy}>
              <Unlink aria-hidden="true" />
              Unlink
            </Button>
          </div>
          {dryRun ? (
            <div data-testid="linear-dry-run" className="rounded-lg bg-muted/50 px-3 py-2 text-sm">
              <p className="font-medium text-foreground">Dry run: nothing was written.</p>
              <p className="text-muted-foreground">{summaryLine(dryRun)}</p>
              {dryRun.samples.match.length ? (
                <p className="mt-1 font-mono text-(length:--text-micro) text-muted-foreground">
                  Matches: {dryRun.samples.match.join(", ")}
                </p>
              ) : null}
              {dryRun.samples.create.length ? (
                <p className="font-mono text-(length:--text-micro) text-muted-foreground">
                  New: {dryRun.samples.create.join(", ")}
                  {dryRun.create > dryRun.samples.create.length ? ` and ${dryRun.create - dryRun.samples.create.length} more` : ""}
                </p>
              ) : null}
              <SyncErrors errors={dryRun.errors} />
            </div>
          ) : null}
        </>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (pickedOption) onLink?.({ linearProject: pickedOption.id, linearTeamId: teamId || undefined });
            else if (url.trim()) onLink?.({ linearProject: url.trim() });
          }}
        >
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              aria-label="Linear project URL"
              placeholder="https://linear.app/…/project/…"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setPicked("");
              }}
              className="sm:flex-1"
            />
            <Button type="submit" size="sm" className="sm:h-9" disabled={busy || (!url.trim() && !pickedOption)}>
              Link
            </Button>
          </div>
          {options ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <select
                aria-label="Pick a Linear project"
                className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm sm:flex-1"
                value={picked}
                onChange={(e) => {
                  setPicked(e.target.value);
                  setUrl("");
                  setTeamId("");
                }}
              >
                <option value="">Pick a Linear project…</option>
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}{o.teams.length ? ` (${o.teams.map((t) => t.key).join(", ")})` : ""}
                  </option>
                ))}
              </select>
              {pickedOption && pickedOption.teams.length > 1 ? (
                <select
                  aria-label="Linear team"
                  className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
                  value={teamId}
                  onChange={(e) => setTeamId(e.target.value)}
                >
                  <option value="">Team…</option>
                  {pickedOption.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              ) : null}
            </div>
          ) : (
            <Button type="button" variant="link" size="sm" className="self-start px-0" onClick={onLoadOptions} disabled={optionsLoading}>
              {optionsLoading ? "Loading Linear projects…" : "Or pick from Linear"}
            </Button>
          )}
        </form>
      )}
      {error ? <SyncErrors errors={[error]} /> : null}
    </section>
  );
}

function useLinearLink(companyId: string, projectId: string) {
  return useQuery({
    queryKey: queryKeys.linearBridge.link(companyId, projectId),
    queryFn: () => linearBridgeApi.getLink(companyId, projectId),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

/** The "Linked to Linear" line on the project page; renders nothing for an unlinked project. */
export function ProjectLinearStatus({ companyId, projectId }: { companyId: string; projectId: string }) {
  const queryClient = useQueryClient();
  const { data } = useLinearLink(companyId, projectId);
  const sync = useMutation({
    mutationFn: () => linearBridgeApi.sync(companyId, projectId),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.linearBridge.link(companyId, projectId), { link: res.link });
      void queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
  });
  if (!data?.link) return null;
  return (
    <LinearProjectStatusBar
      link={data.link}
      syncing={sync.isPending}
      onSyncNow={() => sync.mutate()}
      result={sync.data?.summary ?? null}
      syncError={sync.error ? errorText(sync.error) : null}
    />
  );
}

/** Link settings in the project's Configuration tab. */
export function ProjectLinearSettings({ companyId, projectId }: { companyId: string; projectId: string }) {
  const queryClient = useQueryClient();
  const linkKey = queryKeys.linearBridge.link(companyId, projectId);
  const { data } = useLinearLink(companyId, projectId);
  const [loadOptions, setLoadOptions] = useState(false);
  const options = useQuery({
    queryKey: queryKeys.linearBridge.linearProjects(companyId),
    queryFn: () => linearBridgeApi.listLinearProjects(companyId),
    enabled: loadOptions,
    staleTime: 5 * 60_000,
  });
  const link = useMutation({
    mutationFn: (input: { linearProject: string; linearTeamId?: string }) => linearBridgeApi.link(companyId, projectId, input),
    onSuccess: (res) => queryClient.setQueryData(linkKey, { link: res.link }),
  });
  const unlink = useMutation({
    mutationFn: () => linearBridgeApi.unlink(companyId, projectId),
    onSuccess: () => queryClient.setQueryData(linkKey, { link: null }),
  });
  const dryRun = useMutation({ mutationFn: () => linearBridgeApi.sync(companyId, projectId, true) });
  const sync = useMutation({
    mutationFn: () => linearBridgeApi.sync(companyId, projectId),
    onSuccess: (res) => {
      queryClient.setQueryData(linkKey, { link: res.link });
      void queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
  });
  const failed = link.error ?? unlink.error ?? dryRun.error ?? sync.error ?? options.error;
  return (
    <LinearProjectSettingsPanel
      link={data?.link ?? null}
      options={options.data ?? null}
      optionsLoading={options.isFetching}
      busy={link.isPending || unlink.isPending || dryRun.isPending || sync.isPending}
      error={failed ? errorText(failed) : null}
      dryRun={dryRun.data?.summary ?? null}
      onLink={(input) => link.mutate(input)}
      onLoadOptions={() => setLoadOptions(true)}
      onDryRun={() => dryRun.mutate()}
      onSyncNow={() => sync.mutate()}
      onUnlink={() => unlink.mutate()}
    />
  );
}
