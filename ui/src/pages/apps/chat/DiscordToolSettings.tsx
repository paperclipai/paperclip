import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import type { DiscordToolCapabilities } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { discordToolsApi } from "@/api/discordTools";
import { useQueryView } from "@/components/QueryView";
import { Badge } from "@/components/ui/badge";

export function DiscordCapabilitiesView({
  capabilities,
  error,
  permissionRestricted = false,
}: {
  capabilities?: DiscordToolCapabilities;
  error?: string;
  permissionRestricted?: boolean;
}) {
  return (
    <section className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Read, search, and collaborate in Discord server channels, threads, and
        1:1 direct messages. Deleting bot messages and unpinning messages
        require Paperclip approval.
      </p>
      {permissionRestricted && (
        <p className="text-xs text-muted-foreground">
          Connection management permission is required to inspect live Discord
          bot permissions.
        </p>
      )}
      {error && !permissionRestricted && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!capabilities && !error && !permissionRestricted && (
        <p role="status" className="text-sm text-muted-foreground">
          Checking Discord permissions…
        </p>
      )}
      {capabilities && (
        <div className="space-y-3">
          {capabilities.checkedChannel && (
            <p className="text-xs text-muted-foreground">
              Checked against channel{" "}
              <span className="font-mono text-foreground">
                {capabilities.checkedChannel.name}
              </span>
              . Channel-specific permission overwrites in other channels may
              differ.
            </p>
          )}
          {!capabilities.messageContentIntentEnabled && (
            <div className="rounded-lg border border-border bg-muted p-3 space-y-1">
              <p className="text-sm font-medium">
                Enable Message Content Intent in the Discord Developer Portal
              </p>
              <p className="text-xs text-muted-foreground">
                Message history, search, and thread reads require the privileged
                Message Content Intent on this Discord application.
              </p>
            </div>
          )}
          {capabilities.missingPermissions.length > 0 && (
            <div className="rounded-lg border border-border bg-muted p-3 space-y-2">
              <p className="text-sm font-medium">
                Update Discord bot permissions to unlock all channel tools
              </p>
              <p className="text-sm">
                Grant these permissions on the bot role or channel overwrites in
                Discord Server Settings:
              </p>
              <p className="text-xs font-mono break-words">
                {capabilities.missingPermissions.join(", ")}
              </p>
            </div>
          )}
          <div className="space-y-2">
            {capabilities.permissions.map((item) => (
              <div
                key={item.permission}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-mono">
                    {item.permission}
                    {!item.required && (
                      <span className="ml-1.5 font-sans text-muted-foreground">
                        (optional)
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">{item.detail}</p>
                </div>
                <Badge
                  variant={
                    item.status === "granted"
                      ? "secondary"
                      : item.status === "missing"
                        ? item.required
                          ? "destructive"
                          : "outline"
                        : "outline"
                  }
                >
                  {item.status === "granted"
                    ? "Granted"
                    : item.status === "missing"
                      ? item.required
                        ? "Missing"
                        : "Optional"
                      : "Unverified"}
                </Badge>
              </div>
            ))}
          </div>
          {capabilities.limitations.length > 0 && (
            <ul className="space-y-1 text-xs text-muted-foreground list-disc pl-4">
              {capabilities.limitations.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export function DiscordToolsSettings({
  companyId,
  endpointId,
}: {
  companyId: string;
  endpointId: string;
}) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["discord-capabilities", companyId, endpointId],
    queryFn: () => discordToolsApi.capabilities(companyId, endpointId),
    enabled: open,
    staleTime: 60_000,
  });
  const view = useQueryView(query);
  const isForbidden =
    query.error instanceof ApiError && query.error.status === 403;
  return (
    <details
      className="group text-sm"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-muted-foreground hover:text-foreground">
        <ChevronRight
          className="size-4 transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
        Discord tools
      </summary>
      {open && (
        <div className="mt-4 space-y-3">
          <DiscordCapabilitiesView
            capabilities={query.data}
            permissionRestricted={isForbidden}
            error={
              view.kind === "error" && !isForbidden
                ? describeError(query.error).body
                : undefined
            }
          />
        </div>
      )}
    </details>
  );
}
