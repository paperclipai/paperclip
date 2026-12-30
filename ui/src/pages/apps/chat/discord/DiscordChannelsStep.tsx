import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RefreshCw } from "lucide-react";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";

export function DiscordChannelsStep({
  endpoint,
  agentName,
  onEndpointSaved,
  onContinue,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  onEndpointSaved: (next: ChatEndpoint) => void;
  onContinue: () => void;
  onSaveExit: () => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const resourcesQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.resources(endpoint.id),
    queryFn: () => chatEndpointsApi.listResources(endpoint.id),
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  });
  const resourcesView = useQueryView(resourcesQuery);

  const updateResource = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      chatEndpointsApi.updateResources(endpoint.id, [{ id, enabled }]),
    onSuccess: (updated) => {
      queryClient.setQueryData(
        queryKeys.chatEndpoints.resources(endpoint.id),
        updated,
      );
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't update channel access",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const refreshChannels = useMutation({
    mutationFn: () => chatEndpointsApi.refreshDiscordChannels(endpoint.id),
    onSuccess: (refreshed) => {
      queryClient.setQueryData(
        queryKeys.chatEndpoints.resources(endpoint.id),
        refreshed,
      );
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't refresh Discord channels",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const updateDirectMessages = useMutation({
    mutationFn: (allowDirectMessages: boolean) =>
      chatEndpointsApi.update(endpoint.id, { allowDirectMessages }),
    onSuccess: (next) => {
      onEndpointSaved(next);
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't update direct message setting",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const channels = (resourcesQuery.data ?? []).filter(
    (resource) => resource.availability === "available",
  );
  const enabledCount = channels.filter((channel) => channel.enabled).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">Choose allowed channels</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            New Discord channels start off by default. Enable the server
            channels where people can mention <strong>{agentName}</strong>, or
            allow direct messages.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={resourcesQuery.isFetching || refreshChannels.isPending}
          onClick={() => refreshChannels.mutate()}
        >
          <RefreshCw
            className={
              resourcesQuery.isFetching || refreshChannels.isPending
                ? "size-3.5 animate-spin"
                : "size-3.5"
            }
          />
          Refresh channels
        </Button>
      </div>

      <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3.5">
        <div>
          <p className="text-sm font-medium">Allow direct messages</p>
          <p className="text-xs text-muted-foreground">
            Let linked people message {agentName} directly in Discord DMs.
          </p>
        </div>
        <ToggleSwitch
          aria-label="Allow direct messages"
          checked={endpoint.allowDirectMessages !== false}
          disabled={updateDirectMessages.isPending}
          onCheckedChange={(checked) => updateDirectMessages.mutate(checked)}
        />
      </div>

      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium">
            Server channels ({enabledCount} enabled)
          </h2>
        </div>

        {resourcesView.kind === "error" ? (
          <QueryErrorState
            size="inline"
            error={resourcesQuery.error}
            action="load Discord channels"
            onRetry={resourcesView.retry}
            retrying={resourcesView.isFetching}
          />
        ) : resourcesQuery.isLoading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading permission-verified channels…
          </p>
        ) : channels.length === 0 ? (
          <div className="rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
            No permission-verified text channels were found yet. Grant{" "}
            <strong>{agentName}</strong> access to at least one text channel in
            Discord, then click <strong>Refresh channels</strong>, or continue
            with direct messages.
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border">
            {channels.map((channel) => (
              <div
                key={channel.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className={`min-w-0 ${ANALYTICS_MASK_CLASS}`}>
                  <p className="truncate text-sm font-medium">
                    {channel.label.startsWith("#")
                      ? channel.label
                      : `#${channel.label}`}
                  </p>
                </div>
                <ToggleSwitch
                  aria-label={`Allow ${channel.label}`}
                  checked={channel.enabled}
                  disabled={updateResource.isPending}
                  onCheckedChange={(checked) =>
                    updateResource.mutate({ id: channel.id, enabled: checked })
                  }
                />
              </div>
            ))}
          </div>
        )}
      </div>

      <SetupWizardFooter onSaveExit={onSaveExit}>
        <Button onClick={onContinue}>Continue</Button>
      </SetupWizardFooter>
    </div>
  );
}
