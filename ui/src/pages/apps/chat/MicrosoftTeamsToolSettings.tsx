import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import type { MicrosoftTeamsToolCapabilities } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { microsoftTeamsToolsApi } from "@/api/microsoftTeamsTools";
import { useQueryView } from "@/components/QueryView";
import { Badge } from "@/components/ui/badge";

export function MicrosoftTeamsCapabilitiesView({
  capabilities,
  error,
  permissionRestricted = false,
}: {
  capabilities?: MicrosoftTeamsToolCapabilities;
  error?: string;
  permissionRestricted?: boolean;
}) {
  return (
    <section className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Read, search, and collaborate in Microsoft Teams channels, group chats,
        and 1:1 direct messages. Deleting bot messages requires approval.
      </p>
      {permissionRestricted && (
        <p className="text-xs text-muted-foreground">
          Connection management permission is required to inspect live Microsoft
          Teams bot permissions.
        </p>
      )}
      {error && !permissionRestricted && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!capabilities && !error && !permissionRestricted && (
        <p role="status" className="text-sm text-muted-foreground">
          Checking Microsoft Teams permissions…
        </p>
      )}
      {capabilities && (
        <div className="space-y-3">
          {capabilities.missingPermissions.length > 0 && (
            <div className="rounded-lg border border-border bg-muted p-3 space-y-2">
              <p className="text-sm font-medium">
                Update the Teams app package to unlock history and search tools
              </p>
              <p className="text-sm">
                Messaging and roster checks still work. Download the latest
                Teams app package (<code>.zip</code>) and update or re-upload it
                in Microsoft Teams so Resource-Specific Consent grants these
                permissions without tenant-wide Entra admin consent:
              </p>
              <p className="text-xs font-mono break-words">
                {capabilities.missingPermissions.join(", ")}
              </p>
            </div>
          )}
          <div className="space-y-2">
            {capabilities.rscPermissions.map((item) => (
              <div
                key={item.permission}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-mono">{item.permission}</p>
                  <p className="text-xs text-muted-foreground">{item.detail}</p>
                </div>
                <Badge
                  variant={
                    item.status === "granted"
                      ? "secondary"
                      : item.status === "missing"
                        ? "destructive"
                        : "outline"
                  }
                >
                  {item.status === "granted"
                    ? "Granted"
                    : item.status === "missing"
                      ? "Update app"
                      : "On install"}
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

export function MicrosoftTeamsToolsSettings({
  companyId,
  endpointId,
}: {
  companyId: string;
  endpointId: string;
}) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["microsoft-teams-capabilities", companyId, endpointId],
    queryFn: () => microsoftTeamsToolsApi.capabilities(companyId, endpointId),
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
        Teams tools
      </summary>
      {open && (
        <div className="mt-4 space-y-3">
          <MicrosoftTeamsCapabilitiesView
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
