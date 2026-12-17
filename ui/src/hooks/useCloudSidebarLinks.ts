import { useQuery } from "@tanstack/react-query";
import { cloudApi } from "@/api/cloud";
import type { CloudInstanceHealthStatus } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";
import { cloudStackInviteUrl } from "@/lib/cloudLinks";
import { LIVE_EVENT_FREE_STALE_TIME_MS } from "@/lib/live-reconcile";

/**
 * Resolve the current tenant's feedback and invitation shortcuts from one portfolio read.
 *
 * Cloud owns feedback availability. Its People settings link is limited to
 * stack owners and admins, matching the Members page's invitation shortcut.
 */
export function useCloudSidebarLinks(
  cloud: CloudInstanceHealthStatus | null,
  options: { enabled?: boolean } = {},
) {
  const isCloud = Boolean(cloud);
  const enabled = isCloud && (options.enabled ?? true);
  const cloudStacksQuery = useQuery({
    queryKey: queryKeys.cloud.stacks,
    queryFn: () => cloudApi.listStacks(),
    enabled,
    staleTime: LIVE_EVENT_FREE_STALE_TIME_MS,
  });
  if (!cloud || !enabled) return { inviteUrl: null, slackFeedback: undefined };
  // Read from data, not `isError`: a cached stack list stays answerable while
  // a transient refetch fails. A no-data failure leaves the current stack
  // unknown, so the invitation shortcut stays hidden.
  const currentStack = cloudStacksQuery.data?.stacks.find((stack) => stack.isCurrent);
  const inviteUrl = currentStack?.role === "owner" || currentStack?.role === "admin"
    ? cloudStackInviteUrl(cloud.cloudBaseUrl, currentStack.stackSlug)
    : null;
  return { inviteUrl, slackFeedback: cloudStacksQuery.data?.slackFeedback };
}
