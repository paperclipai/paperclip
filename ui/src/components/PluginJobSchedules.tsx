import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import type { PluginJobRecord } from "@paperclipai/shared";
import { pluginsApi } from "@/api/plugins";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { QueryErrorState, QueryPlaceholder, useQueryView } from "@/components/QueryView";

function formatNextRun(value: PluginJobRecord["nextRunAt"]) {
  return value ? new Date(value).toLocaleString() : "Not scheduled";
}

function JobRow({ pluginId, job, canManage }: { pluginId: string; job: PluginJobRecord; canManage: boolean }) {
  const queryClient = useQueryClient();
  const [edited, setEdited] = useState<string | null>(null);
  const draft = edited ?? job.schedule;
  const [error, setError] = useState<string | null>(null);
  const overridden = Boolean(job.scheduleOverride);
  const paused = job.status === "paused";
  const mutation = useMutation({
    mutationFn: (input: { schedule?: string; paused?: boolean; reset?: true }) =>
      pluginsApi.updateJob(pluginId, job.id, input),
    onSuccess: (updated) => {
      setError(null);
      setEdited(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.plugins.jobs(pluginId) });
    },
    onError: (err) => setError(describeError(err).body),
  });

  return (
    <div className="space-y-2 rounded-md border p-3" data-testid={`plugin-job-${job.jobKey}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-sm">{job.jobKey}</span>
        <div className="flex items-center gap-2">
          {overridden ? <Badge variant="outline">Custom schedule</Badge> : null}
          <Badge variant={paused ? "secondary" : "default"}>{paused ? "Paused" : job.status}</Badge>
        </div>
      </div>
      {canManage ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label={`Cron schedule for ${job.jobKey}`}
            className="h-8 w-56 font-mono text-base md:text-xs"
            value={draft}
            onChange={(event) => setEdited(event.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={mutation.isPending || !draft.trim() || draft.trim() === job.schedule}
            onClick={() => mutation.mutate({ schedule: draft.trim() })}
          >
            Save schedule
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate({ paused: !paused })}
          >
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={mutation.isPending || (!overridden && !job.pausedByOperator)}
            onClick={() => mutation.mutate({ reset: true })}
          >
            Reset to default
          </Button>
        </div>
      ) : (
        <p className="text-sm">
          Schedule: <span className="font-mono">{job.schedule || "none"}</span>
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Default: <span className="font-mono">{job.defaultSchedule || "none"}</span> · Next run: {formatNextRun(job.nextRunAt)}
      </p>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

export function PluginJobSchedules({ pluginId, canManage }: { pluginId: string; canManage: boolean }) {
  const jobsQuery = useQuery({
    queryKey: queryKeys.plugins.jobs(pluginId),
    queryFn: () => pluginsApi.listJobs(pluginId),
  });
  const view = useQueryView(jobsQuery);
  const jobs = (jobsQuery.data ?? []).filter((job) => job.defaultSchedule !== null && job.defaultSchedule !== undefined);

  if (view.kind === "error") {
    return <QueryErrorState size="panel" error={view.error} action="load plugin jobs" onRetry={view.retry} retrying={view.isFetching} />;
  }
  if (jobsQuery.data && jobs.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-1.5">
          <CalendarClock className="h-4 w-4" />
          Job schedules
        </CardTitle>
        <CardDescription>
          {canManage
            ? "Override when this plugin's scheduled jobs run. Overrides persist across plugin upgrades."
            : "Only instance admins can change when this plugin's scheduled jobs run."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {jobsQuery.data ? jobs.map((job) => <JobRow key={job.id} pluginId={pluginId} job={job} canManage={canManage} />) : <QueryPlaceholder size="inline" label="Loading jobs" />}
      </CardContent>
    </Card>
  );
}
