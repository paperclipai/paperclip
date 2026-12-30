import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  Loader2,
} from "lucide-react";
import {
  buildMicrosoftTeamsAppManifest,
  defaultMicrosoftTeamsAppConfiguration,
  microsoftTeamsAppConfigurationSchema,
  type MicrosoftTeamsAppConfiguration,
} from "@paperclipai/shared";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { chatEndpointSetupResumeQuery } from "@/lib/chat-endpoint-setup-query";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

function triggerBrowserZipDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function MicrosoftTeamsPackageCard({
  endpoint,
  agentName,
  avatarUrl,
  onEndpointSaved,
  onDownloaded,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  avatarUrl?: string | null;
  onEndpointSaved?: (next: ChatEndpoint) => void;
  onDownloaded?: () => void;
}) {
  const { pushToast } = useToast();
  const savedTeamsApp = useMemo(
    () =>
      endpoint.setup?.teamsApp ??
      defaultMicrosoftTeamsAppConfiguration(agentName),
    [agentName, endpoint.setup?.teamsApp],
  );
  const [draft, setDraft] = useState<MicrosoftTeamsAppConfiguration>(savedTeamsApp);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [manifestCopied, setManifestCopied] = useState(false);
  const [downloadedFilename, setDownloadedFilename] = useState<string | null>(
    null,
  );
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(savedTeamsApp);
  }, [savedTeamsApp]);

  const validation = microsoftTeamsAppConfigurationSchema.safeParse(draft);
  const isDirty =
    validation.success &&
    JSON.stringify(validation.data) !== JSON.stringify(savedTeamsApp);

  const manifestJson = useMemo(() => {
    const validApp = validation.success ? validation.data : savedTeamsApp;
    return JSON.stringify(
      buildMicrosoftTeamsAppManifest({
        clientId: endpoint.botExternalId ?? "",
        app: validApp,
        agentName,
        messagingEndpoint: endpoint.setup?.messagingEndpoint,
        allowPlaceholderClientId: true,
      }),
      null,
      2,
    );
  }, [
    agentName,
    endpoint.botExternalId,
    endpoint.setup?.messagingEndpoint,
    savedTeamsApp,
    validation,
  ]);

  useEffect(() => {
    setManifestCopied(false);
  }, [manifestJson]);

  const saveDetailsMutation = useMutation({
    mutationFn: (teamsApp: MicrosoftTeamsAppConfiguration) =>
      chatEndpointsApi.update(endpoint.id, { teamsApp }),
    onSuccess: (next) => {
      onEndpointSaved?.(next);
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't save Teams app details",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const downloadMutation = useMutation({
    mutationFn: async () => {
      setDownloadError(null);
      if (!validation.success) {
        throw new Error(
          validation.error.issues[0]?.message ??
            "Check your Teams app name and descriptions before downloading.",
        );
      }
      if (isDirty) {
        const updated = await saveDetailsMutation.mutateAsync(validation.data);
        onEndpointSaved?.(updated);
      }
      const pkg = await chatEndpointsApi.downloadMicrosoftTeamsAppPackage(
        endpoint.id,
      );
      const refreshed = await chatEndpointsApi
        .get(endpoint.id)
        .catch(() => null);
      if (refreshed) {
        onEndpointSaved?.(refreshed);
      }
      return pkg;
    },
    onSuccess: ({ blob, filename }) => {
      triggerBrowserZipDownload(blob, filename);
      setDownloadedFilename(filename);
      onDownloaded?.();
    },
    onError: (error) => {
      setDownloadError(describeError(error).body);
    },
  });

  const fieldError = (field: keyof MicrosoftTeamsAppConfiguration) =>
    validation.success
      ? null
      : validation.error.issues.find((issue) => issue.path[0] === field)
          ?.message ?? null;

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt={`${agentName} avatar preview`}
                className="size-12 shrink-0 rounded-md border border-border bg-muted/40 object-contain"
              />
            ) : null}
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{draft.shortName}</p>
              <p className="truncate text-xs text-muted-foreground">
                Complete Teams app bundle: <code className="font-mono">manifest.json</code>,{" "}
                <code className="font-mono">color.png</code> (192×192), and{" "}
                <code className="font-mono">outline.png</code> (32×32 white silhouette)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Dialog>
              <DialogTrigger asChild>
                <Button type="button" variant="outline" size="sm">
                  <FileCode2 className="size-4" />
                  View manifest.json
                </Button>
              </DialogTrigger>
              <DialogContent className={cn("max-w-2xl", ANALYTICS_MASK_CLASS)}>
                <DialogHeader>
                  <DialogTitle>Microsoft Teams app manifest</DialogTitle>
                  <DialogDescription>
                    Included inside the downloadable <code className="font-mono">.zip</code>{" "}
                    package alongside your agent&apos;s generated icons.
                  </DialogDescription>
                </DialogHeader>
                <Textarea
                  aria-label="Microsoft Teams app manifest"
                  readOnly
                  value={manifestJson}
                  className="max-h-96 min-h-64 overflow-y-auto font-mono text-xs"
                />
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void copyTextToClipboard(manifestJson).then(
                        () => setManifestCopied(true),
                        () =>
                          pushToast({
                            title: "Couldn't copy manifest",
                            tone: "error",
                          }),
                      );
                    }}
                  >
                    {manifestCopied ? (
                      <Check className="size-4" />
                    ) : (
                      <Copy className="size-4" />
                    )}
                    {manifestCopied ? "Copied" : "Copy manifest"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Button
              type="button"
              disabled={
                !validation.success ||
                !endpoint.botExternalId ||
                downloadMutation.isPending ||
                saveDetailsMutation.isPending
              }
              onClick={() => downloadMutation.mutate()}
            >
              {downloadMutation.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Download className="size-4" />
              )}
              Download Teams app package (.zip)
            </Button>
          </div>
        </div>

        {downloadedFilename ? (
          <p
            role="status"
            className="flex items-start gap-2 text-xs text-(--status-task-done)"
          >
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
            <span>
              Downloaded <code className="font-mono">{downloadedFilename}</code>.
              Upload this <code className="font-mono">.zip</code> file in Microsoft Teams below.
            </span>
          </p>
        ) : null}

        {downloadError ? (
          <p role="alert" className="text-sm text-destructive">
            {downloadError}
          </p>
        ) : null}

        <div className="border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
          >
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform",
                detailsOpen && "rotate-180",
              )}
            />
            Customize app name &amp; descriptions
          </button>

          {detailsOpen ? (
            <div className="mt-3 grid gap-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="teams-app-short-name"
                      className="text-xs font-medium"
                    >
                      Short name
                    </label>
                    <span className="text-xs text-muted-foreground">
                      {draft.shortName.trim().length}/30
                    </span>
                  </div>
                  <Input
                    id="teams-app-short-name"
                    value={draft.shortName}
                    maxLength={30}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        shortName: event.target.value,
                      }))
                    }
                  />
                  {fieldError("shortName") ? (
                    <p role="alert" className="text-xs text-destructive">
                      {fieldError("shortName")}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="teams-app-full-name"
                      className="text-xs font-medium"
                    >
                      Full name
                    </label>
                    <span className="text-xs text-muted-foreground">
                      {draft.fullName.trim().length}/100
                    </span>
                  </div>
                  <Input
                    id="teams-app-full-name"
                    value={draft.fullName}
                    maxLength={100}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        fullName: event.target.value,
                      }))
                    }
                  />
                  {fieldError("fullName") ? (
                    <p role="alert" className="text-xs text-destructive">
                      {fieldError("fullName")}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="teams-app-short-description"
                    className="text-xs font-medium"
                  >
                    Short description
                  </label>
                  <span className="text-xs text-muted-foreground">
                    {draft.shortDescription.trim().length}/80
                  </span>
                </div>
                <Input
                  id="teams-app-short-description"
                  value={draft.shortDescription}
                  maxLength={80}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      shortDescription: event.target.value,
                    }))
                  }
                />
                {fieldError("shortDescription") ? (
                  <p role="alert" className="text-xs text-destructive">
                    {fieldError("shortDescription")}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="teams-app-full-description"
                    className="text-xs font-medium"
                  >
                    Full description (shown to installers)
                  </label>
                  <span className="text-xs text-muted-foreground">
                    {draft.fullDescription.trim().length}/4000
                  </span>
                </div>
                <Textarea
                  id="teams-app-full-description"
                  value={draft.fullDescription}
                  className="min-h-24 text-xs"
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      fullDescription: event.target.value,
                    }))
                  }
                />
                {fieldError("fullDescription") ? (
                  <p role="alert" className="text-xs text-destructive">
                    {fieldError("fullDescription")}
                  </p>
                ) : null}
              </div>

              {isDirty ? (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saveDetailsMutation.isPending}
                    onClick={() =>
                      validation.success &&
                      saveDetailsMutation.mutate(validation.data)
                    }
                  >
                    {saveDetailsMutation.isPending && (
                      <Loader2 className="size-4 animate-spin" />
                    )}
                    Save app details
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function MicrosoftTeamsPackageStep({
  endpoint,
  agentName,
  avatarUrl,
  onEndpointSaved,
  onPackageDownloaded,
  onContinue,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  avatarUrl?: string | null;
  onEndpointSaved: (next: ChatEndpoint) => void;
  onPackageDownloaded: () => void;
  onContinue: () => void;
  onSaveExit: () => void;
}) {
  const webhookPoll = useQuery(
    chatEndpointSetupResumeQuery(endpoint.id, {
      enabled: !endpoint.setup?.webhookVerifiedAt,
      pollUntilWebhookVerified: !endpoint.setup?.webhookVerifiedAt,
    }),
  );

  useEffect(() => {
    if (webhookPoll.data?.setup?.webhookVerifiedAt && !endpoint.setup?.webhookVerifiedAt) {
      onEndpointSaved(webhookPoll.data);
    }
  }, [endpoint.setup?.webhookVerifiedAt, onEndpointSaved, webhookPoll.data]);

  const webhookVerified = Boolean(
    endpoint.setup?.webhookVerifiedAt ??
      webhookPoll.data?.setup?.webhookVerifiedAt,
  );

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold">
          Install {agentName} in Microsoft Teams
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Download the ready-to-upload Teams app package (<code className="font-mono">.zip</code>)
          and add it to Microsoft Teams. No Teams Developer Portal editing or Entra Graph admin consent is required.
        </p>
      </div>

      <MicrosoftTeamsPackageCard
        endpoint={endpoint}
        agentName={agentName}
        avatarUrl={avatarUrl}
        onEndpointSaved={onEndpointSaved}
        onDownloaded={onPackageDownloaded}
      />

      <ol className="list-decimal space-y-2.5 pl-5 text-sm">
        <li>
          <a
            href="https://teams.microsoft.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4"
          >
            Open Microsoft Teams <ExternalLink className="inline size-3" />
          </a>{" "}
          and choose <strong>Apps · Manage your apps · Upload an app · Upload a custom app</strong>,
          then select the downloaded <code className="font-mono">.zip</code> file. (If custom app
          sideloading is restricted, upload or approve the package in the{" "}
          <a
            href="https://admin.teams.microsoft.com/policies/manage-apps"
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4"
          >
            Teams admin center <ExternalLink className="inline size-3" />
          </a>
          .)
        </li>
        <li>
          Add <strong>{agentName}</strong> to your personal chat, or to an intended
          team or group chat. One team install covers its standard channels,
          not private channels. Private and shared channels require a separate
          app installation and are not supported in this release.
        </li>
      </ol>

      <div className="rounded-lg border border-border bg-muted/40 p-3.5 text-xs text-muted-foreground space-y-1.5">
        <p>
          Paperclip does not use Teams single sign-on in this release. The bundled{" "}
          <code className="font-mono">webApplicationInfo</code> (<code className="font-mono">resource: &quot;https://paperclip.ing&quot;</code>)
          only associates the RSC permissions (<code className="font-mono">ChannelMessage.Read.Group</code>,{" "}
          <code className="font-mono">ChatMessage.Read.Chat</code>, and{" "}
          <code className="font-mono">ChannelSettings.Read.Group</code>) with your Entra Application ID;
          these are not Microsoft Graph permissions in Entra, and you do not need to register an Entra
          Application ID URI.
        </p>
        <p>
          Those Teams <code className="font-mono">resourceSpecific</code> permissions let the bot
          read installed team channel metadata and receive every message in an installed team or
          group chat while Paperclip enforces your Allowed Channels and group-chat toggles.{" "}
          <code className="font-mono">supportsFiles: true</code> enables native file receipt and consent-based sending in personal chats.
        </p>
      </div>

      {webhookVerified ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-(--status-task-done)/30 bg-(--status-task-done)/10 p-3 text-sm"
        >
          <CheckCircle2 className="size-4 shrink-0 text-(--status-task-done)" />
          <span>
            Microsoft Teams reached your Paperclip messaging endpoint. Continue to connect your account.
          </span>
        </div>
      ) : null}

      <SetupWizardFooter onSaveExit={onSaveExit}>
        <Button onClick={onContinue}>
          Continue
        </Button>
      </SetupWizardFooter>
    </div>
  );
}
