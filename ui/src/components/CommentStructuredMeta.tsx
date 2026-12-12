import { memo, useMemo } from "react";
import { Terminal } from "lucide-react";
import { buildUnifiedLabelCatalogIndex, type IssueLabel } from "@paperclipai/shared";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import type { CompanyUserProfile } from "../lib/company-members";
import { useOptionalCompanyLabelCatalog } from "../hooks/useOptionalCompanyLabelCatalog";
import { useCompany } from "../context/CompanyContext";
import { cn } from "../lib/utils";
import { UnifiedLabelPill } from "./UnifiedLabels";

export function initialsForProfile(profile: string): string {
  const parts = profile.trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
  }
  return profile.trim().slice(0, 2).toUpperCase() || "PR";
}

export interface ResolvedActorProfileAttribution {
  profile: string;
  viaUserLabel: string | null;
  isEphemeralProfile: boolean;
}

/**
 * Resolves `--as <profile>` comment attribution so profile-attributed comments
 * render `<actorProfile> via <user>` (delegated human session) or
 * `<actorProfile>` + `profile` pill (`local-board` / unauthenticated local mode)
 * instead of `local-board`, `You`, or `User`.
 */
export function resolveActorProfileAttribution(input: {
  actorProfile?: string | null;
  authorUserId?: string | null;
  userLabelMap?: ReadonlyMap<string, string> | null;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile> | null;
}): ResolvedActorProfileAttribution | null {
  const profile = input.actorProfile?.trim();
  if (!profile) return null;

  const rawUserId = input.authorUserId?.trim() || null;
  if (!rawUserId || rawUserId === "local-board") {
    return {
      profile,
      viaUserLabel: null,
      isEphemeralProfile: true,
    };
  }

  const mappedProfileLabel = input.userProfileMap?.get(rawUserId)?.label?.trim();
  const mappedUserLabel = input.userLabelMap?.get(rawUserId)?.trim();
  const fallbackUserLabel = rawUserId.startsWith("user-")
    ? rawUserId.slice("user-".length)
    : rawUserId;

  return {
    profile,
    viaUserLabel: mappedProfileLabel || mappedUserLabel || fallbackUserLabel,
    isEphemeralProfile: false,
  };
}

export const ActorProfileIdentity = memo(function ActorProfileIdentity({
  attribution,
  showAvatar = true,
  className,
}: {
  attribution: ResolvedActorProfileAttribution;
  showAvatar?: boolean;
  className?: string;
}) {
  return (
    <span
      data-testid="comment-actor-profile"
      className={cn("inline-flex min-w-0 items-center gap-1.5", className)}
    >
      {showAvatar ? (
        <Avatar size="sm" className="shrink-0">
          <AvatarFallback className="font-mono text-(length:--text-nano)">
            {initialsForProfile(attribution.profile)}
          </AvatarFallback>
        </Avatar>
      ) : null}
      <span className="truncate font-mono text-xs font-medium text-foreground">
        {attribution.profile}
      </span>
      {attribution.viaUserLabel ? (
        <span className="shrink-0 truncate text-xs text-muted-foreground">
          via {attribution.viaUserLabel}
        </span>
      ) : (
        <Badge
          variant="outline"
          className="gap-1 px-1.5 py-0 font-mono text-(length:--text-nano) font-normal text-muted-foreground"
        >
          <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
          profile
        </Badge>
      )}
    </span>
  );
});

export const CommentKvLabelsBar = memo(function CommentKvLabelsBar({
  kvLabels,
  catalog,
  companyId,
  className,
}: {
  kvLabels?: Record<string, string> | null;
  catalog?: readonly IssueLabel[];
  companyId?: string | null;
  className?: string;
}) {
  let contextCompanyId: string | null = null;
  try {
    contextCompanyId = useCompany().selectedCompanyId;
  } catch {
    contextCompanyId = null;
  }
  const effectiveCatalog = useOptionalCompanyLabelCatalog(
    companyId ?? contextCompanyId,
    catalog,
  );
  const catalogIndex = useMemo(
    () => buildUnifiedLabelCatalogIndex(effectiveCatalog),
    [effectiveCatalog],
  );
  const entries = useMemo(() => {
    if (!kvLabels) return [];
    return Object.entries(kvLabels).filter(
      ([key, value]) => typeof key === "string" && key.length > 0 && typeof value === "string",
    );
  }, [kvLabels]);

  if (entries.length === 0) return null;

  return (
    <div
      data-testid="comment-kv-labels"
      className={cn("mt-2 flex flex-wrap items-center gap-1.5", className)}
    >
      {entries.map(([key, value]) => (
        <UnifiedLabelPill
          key={key}
          labelKey={key}
          value={value}
          catalogIndex={catalogIndex}
        />
      ))}
    </div>
  );
});
