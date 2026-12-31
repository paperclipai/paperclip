import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Download, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";

export interface TelegramAvatarProps {
  endpointId?: string;
  agentName: string;
  botUsername?: string | null;
  avatarUrl: string;
  avatarSyncedAt?: string | null;
}

/** Manual BotFather avatar download shared by Telegram setup and Settings. */
export function TelegramAvatarContent({
  agentName,
  botUsername,
  avatarUrl,
  compact = false,
}: TelegramAvatarProps & { compact?: boolean }) {
  const id = useId();
  const cleanUsername = botUsername?.replace(/^@/, "").trim();
  const slug = (cleanUsername || agentName).replace(/[^a-zA-Z0-9_-]+/g, "-") || "agent";
  const filename = `${slug}-avatar.png`;
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);

  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(false);
    try {
      const response = await fetch(avatarUrl);
      if (
        !response.ok ||
        !response.headers.get("content-type")?.startsWith("image/png")
      ) {
        throw new Error("Avatar unavailable");
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch {
      setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-6">
      <section
        aria-labelledby={`${id}-download`}
        className="flex flex-col items-start gap-6 sm:flex-row sm:items-center"
      >
        <img
          src={avatarUrl}
          width={512}
          height={512}
          alt={`${agentName}’s avatar`}
          className="size-36 shrink-0 rounded-lg bg-muted object-contain"
        />
        <div className="space-y-3">
          <div className="space-y-1">
            <h2 id={`${id}-download`} className="text-sm font-semibold">
              {compact
                ? "Download your agent’s avatar"
                : "1. Download your agent’s avatar"}
            </h2>
            <p className="text-xs text-muted-foreground">
              PNG · 512 × 512 · Ready for Telegram
            </p>
          </div>
          <Button variant="outline" asChild>
            <a
              href={avatarUrl}
              download={filename}
              aria-disabled={downloading}
              onClick={(event) => {
                event.preventDefault();
                void download();
              }}
            >
              {downloading ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Download className="size-4" />
              )}
              Download avatar
            </a>
          </Button>
          {downloadError && (
            <p role="alert" className="text-sm text-destructive">
              Couldn’t download the avatar. Try downloading it again.
            </p>
          )}
        </div>
      </section>

      <details open={compact ? undefined : true} className="space-y-4">
        <summary
          className={
            compact
              ? "cursor-pointer text-sm underline underline-offset-4"
              : "hidden"
          }
        >
          How to set the bot picture in BotFather
        </summary>
        <section aria-labelledby={`${id}-upload`} className="space-y-3">
          <div className="space-y-1">
            <h2 id={`${id}-upload`} className="text-sm font-semibold">
              {compact
                ? "Upload it with BotFather"
                : "2. Upload it with BotFather"}
            </h2>
            <p className="text-sm text-muted-foreground">
              Telegram sets bot profile pictures through BotFather.
            </p>
          </div>
          <ol className="list-decimal space-y-2.5 pl-5 text-sm">
            <li>
              <a
                href="https://t.me/BotFather"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Open @BotFather <ExternalLink className="inline size-3" />
              </a>{" "}
              and send <code className="font-mono">/setuserpic</code>.
            </li>
            <li>
              Choose{" "}
              <strong>
                {cleanUsername ? `@${cleanUsername}` : agentName}
              </strong>
              .
            </li>
            <li>
              Send{" "}
              <span className="break-all font-mono text-xs">{filename}</span> as
              a photo (not as a file) to update the bot&apos;s avatar.
            </li>
          </ol>
        </section>
      </details>
    </div>
  );
}

export function TelegramAvatarSettings(props: TelegramAvatarProps) {
  const queryClient = useQueryClient();
  const [syncedAt, setSyncedAt] = useState<string | null>(
    props.avatarSyncedAt ?? null,
  );
  const syncMutation = useMutation({
    mutationFn: () => chatEndpointsApi.syncTelegramAvatar(props.endpointId!),
    onSuccess: (result) => {
      setSyncedAt(result.avatarSyncedAt);
      if (props.endpointId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.chatEndpoints.detail(props.endpointId),
        });
      }
    },
  });

  return (
    <details className="space-y-4 rounded-lg border border-border p-4">
      <summary className="cursor-pointer text-sm font-semibold">
        Bot avatar
      </summary>
      <div className="space-y-4 pt-3">
        {props.endpointId && (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              disabled={syncMutation.isPending}
              onClick={() => syncMutation.mutate()}
            >
              {syncMutation.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : syncMutation.isSuccess ? (
                <Check className="size-4" />
              ) : (
                <RefreshCw className="size-4" />
              )}
              {syncMutation.isPending
                ? "Syncing…"
                : syncMutation.isSuccess
                  ? "Avatar synced"
                  : "Sync avatar to Telegram"}
            </Button>
            {syncedAt && (
              <span className="text-xs text-muted-foreground">
                Synced to Telegram
              </span>
            )}
          </div>
        )}
        {syncMutation.error && (
          <p role="alert" className="text-sm text-destructive">
            {describeError(syncMutation.error).body}
          </p>
        )}
        <TelegramAvatarContent {...props} compact />
      </div>
    </details>
  );
}
