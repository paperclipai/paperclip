import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PatchInstanceGeneralSettings, BackupRetentionPolicy } from "@paperclipai/shared";
import {
  DAILY_RETENTION_PRESETS,
  WEEKLY_RETENTION_PRESETS,
  MONTHLY_RETENTION_PRESETS,
  DEFAULT_BACKUP_RETENTION,
} from "@paperclipai/shared";
import { LogOut } from "lucide-react";
import { describeError } from "@/api/errors";
import { healthApi } from "@/api/health";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { ModeBadge } from "@/components/access/ModeBadge";
import { Button } from "../components/ui/button";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { cn } from "../lib/utils";
import { useSignOut } from "@/hooks/useSignOut";
import {
  SettingsChoice,
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/settings/SettingsGroup";

const FEEDBACK_TERMS_URL = import.meta.env.VITE_FEEDBACK_TERMS_URL?.trim() || "https://paperclip.ing/tos";

export function InstanceGeneralSettings({ embedded = false }: { embedded?: boolean }) {
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);

  const signOutMutation = useSignOut();

  useEffect(() => {
    if (embedded) return;
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "General" },
    ]);
  }, [embedded, setBreadcrumbs]);

  const generalQuery = useQuery({
    queryKey: queryKeys.instance.generalSettings,
    queryFn: () => instanceSettingsApi.getGeneral(),
  });
  const generalView = useQueryView(generalQuery);
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
  });

  const updateGeneralMutation = useMutation({
    mutationFn: instanceSettingsApi.updateGeneral,
    onMutate: () => {
      setActionError(null);
      signOutMutation.reset();
    },
    onSuccess: async () => {
      setActionError(null);
      signOutMutation.reset();
      await queryClient.invalidateQueries({ queryKey: queryKeys.instance.generalSettings });
    },
    onError: (error) => {
      setActionError(describeError(error).body);
    },
  });

  if (generalQuery.isLoading || generalView.kind === "reconnecting" || healthQuery.isLoading) {
    return <div className="text-sm text-muted-foreground">Loading general settings...</div>;
  }

  if (generalView.kind === "error") {
    return (
      <QueryErrorState
        size={embedded ? "panel" : "page"}
        error={generalQuery.error}
        action="load general settings"
        onRetry={generalView.retry}
        retrying={generalView.isFetching}
      />
    );
  }

  const censorUsernameInLogs = generalQuery.data?.censorUsernameInLogs === true;
  const feedbackDataSharingPreference = generalQuery.data?.feedbackDataSharingPreference ?? "prompt";
  const backupRetention: BackupRetentionPolicy = generalQuery.data?.backupRetention ?? DEFAULT_BACKUP_RETENTION;
  const hiddenSettings = new Set(healthQuery.data?.hiddenSettings ?? []);
  const showDeploymentStatus = !hiddenSettings.has("instance.general.deploymentStatus");
  const showCensorUsernameInLogs = !hiddenSettings.has("instance.general.censorUsernameInLogs");
  const showBackupRetention = !hiddenSettings.has("instance.general.backupRetention");
  const showFeedbackDataSharing = !hiddenSettings.has("instance.general.feedbackDataSharingPreference");
  const showSignOut = !hiddenSettings.has("instance.general.signOut");
  const visibleTopics = [
    ...(showCensorUsernameInLogs ? ["log display"] : []),
    ...(showBackupRetention ? ["backup retention"] : []),
    ...(showFeedbackDataSharing ? ["data sharing"] : []),
  ];
  const topicSummary = visibleTopics.length > 2
    ? `${visibleTopics.slice(0, -1).join(", ")}, and ${visibleTopics[visibleTopics.length - 1]}`
    : visibleTopics.join(" and ");
  const visibleActionError = signOutMutation.error
    ? describeError(signOutMutation.error).body
    : actionError;

  const busy = updateGeneralMutation.isPending || signOutMutation.isPending;
  const body = (
    <>
      {!embedded ? (
        <SettingsPageHeader
          title="General"
          description={
            <>
              Configure instance-wide preferences
              {visibleTopics.length > 0 ? <> including {topicSummary}</> : null}.
            </>
          }
        />
      ) : null}

      {visibleActionError && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {visibleActionError}
        </div>
      )}

      {showDeploymentStatus && (
        <SettingsGroup
          title={
            <span className="flex items-center gap-2">
              Deployment and auth
              <ModeBadge
                deploymentMode={healthQuery.data?.deploymentMode}
                deploymentExposure={healthQuery.data?.deploymentExposure}
              />
            </span>
          }
          description={
            healthQuery.data?.deploymentMode === "local_trusted"
              ? "Local trusted mode is optimized for a local operator. Browser requests run as local board context and no sign-in is required."
              : healthQuery.data?.deploymentExposure === "public"
                ? "Authenticated public mode requires sign-in for board access and is intended for public URLs."
                : "Authenticated private mode requires sign-in and is intended for LAN, VPN, or other private-network deployments."
          }
        >
          <StatusRow
            label="Auth readiness"
            value={healthQuery.data?.authReady ? "Ready" : "Not ready"}
            ok={Boolean(healthQuery.data?.authReady)}
          />
          <StatusRow
            label="Bootstrap status"
            value={healthQuery.data?.bootstrapStatus === "bootstrap_pending" ? "Setup required" : "Ready"}
            ok={healthQuery.data?.bootstrapStatus !== "bootstrap_pending"}
          />
          <StatusRow
            label="Bootstrap invite"
            value={healthQuery.data?.bootstrapInviteActive ? "Active" : "None"}
          />
        </SettingsGroup>
      )}

      {showCensorUsernameInLogs && (
        <SettingsGroup title="Logs">
          <SettingsRow
            label="Censor username in logs"
            description="Hide the username segment in home-directory paths and similar log output. Standalone username mentions outside of paths are not yet masked in the live transcript view. Off by default."
          >
            <ToggleSwitch
              checked={censorUsernameInLogs}
              onCheckedChange={() => updateGeneralMutation.mutate({ censorUsernameInLogs: !censorUsernameInLogs })}
              disabled={busy}
              aria-label="Toggle username log censoring"
            />
          </SettingsRow>
        </SettingsGroup>
      )}

      {showBackupRetention && (
        <SettingsGroup
          title="Backup retention"
          description="Automatic database backups run roughly every hour and are compressed with gzip. Within the daily window every backup is kept; beyond it, one per week and one per month are kept."
        >
          <SettingsRow label="Daily" description="Keep every backup for">
            <SettingsChoice
              ariaLabel="Daily backup retention"
              options={DAILY_RETENTION_PRESETS.map((days) => ({ value: days, label: `${days} days` }))}
              value={backupRetention.dailyDays}
              disabled={busy}
              onChange={(days) =>
                updateGeneralMutation.mutate({ backupRetention: { ...backupRetention, dailyDays: days } })
              }
            />
          </SettingsRow>
          <SettingsRow label="Weekly" description="Then keep one a week for">
            <SettingsChoice
              ariaLabel="Weekly backup retention"
              options={WEEKLY_RETENTION_PRESETS.map((weeks) => ({
                value: weeks,
                label: weeks === 1 ? "1 week" : `${weeks} weeks`,
              }))}
              value={backupRetention.weeklyWeeks}
              disabled={busy}
              onChange={(weeks) =>
                updateGeneralMutation.mutate({ backupRetention: { ...backupRetention, weeklyWeeks: weeks } })
              }
            />
          </SettingsRow>
          <SettingsRow label="Monthly" description="Then keep one a month for">
            <SettingsChoice
              ariaLabel="Monthly backup retention"
              options={MONTHLY_RETENTION_PRESETS.map((months) => ({
                value: months,
                label: months === 1 ? "1 month" : `${months} months`,
              }))}
              value={backupRetention.monthlyMonths}
              disabled={busy}
              onChange={(months) =>
                updateGeneralMutation.mutate({ backupRetention: { ...backupRetention, monthlyMonths: months } })
              }
            />
          </SettingsRow>
        </SettingsGroup>
      )}

      {showFeedbackDataSharing && (
        <SettingsGroup
          title="AI feedback sharing"
          description={
            <>
              Whether a thumbs up or thumbs down can send the voted AI output to Paperclip Labs.
              Votes are always saved locally.
              {FEEDBACK_TERMS_URL ? (
                <>
                  {" "}
                  <a
                    href={FEEDBACK_TERMS_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-4 hover:text-foreground"
                  >
                    Read our terms of service
                  </a>
                </>
              ) : null}
            </>
          }
        >
          <SettingsRow
            label="Share voted outputs"
            description={
              feedbackDataSharingPreference === "prompt"
                ? "No default is saved yet. The next vote asks once and saves the answer here."
                : feedbackDataSharingPreference === "allowed"
                  ? "Voted AI outputs are shared automatically."
                  : "Voted AI outputs stay local."
            }
          >
            <SettingsChoice
              ariaLabel="AI feedback sharing"
              options={[
                { value: "allowed", label: "Always allow" },
                { value: "not_allowed", label: "Don't allow" },
              ]}
              value={feedbackDataSharingPreference === "prompt" ? undefined : feedbackDataSharingPreference}
              disabled={busy}
              onChange={(value) =>
                updateGeneralMutation.mutate({
                  feedbackDataSharingPreference: value as "allowed" | "not_allowed",
                })
              }
            />
          </SettingsRow>
          <div className="bg-muted/40 px-5 py-3 text-xs leading-relaxed text-muted-foreground">
            To retest the first-use prompt in local dev, remove the{" "}
            <code>feedbackDataSharingPreference</code> key from the{" "}
            <code>instance_settings.general</code> JSON row for this instance, or set it back to{" "}
            <code>"prompt"</code>. Unset and <code>"prompt"</code> both mean no default has been
            chosen yet.
          </div>
        </SettingsGroup>
      )}

      {showSignOut && (
        <SettingsGroup title="Account">
          <SettingsRow
            label="Sign out"
            description="Sign out of this Paperclip instance and go back to the login page."
          >
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setActionError(null);
                signOutMutation.mutate();
              }}
            >
              <LogOut className="size-4" />
              {signOutMutation.isPending ? "Signing out..." : "Sign out"}
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
    </>
  );

  return embedded ? <div className="flex flex-col gap-8">{body}</div> : <SettingsPage>{body}</SettingsPage>;
}

function StatusRow({ label, value, ok }: { label: string; value: string; ok?: boolean }) {
  return (
    <SettingsRow label={label}>
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        {ok !== undefined ? (
          <span
            aria-hidden
            className={cn("size-2 rounded-full", ok ? "bg-(--status-task-done)" : "bg-destructive")}
          />
        ) : null}
        {value}
      </span>
    </SettingsRow>
  );
}
