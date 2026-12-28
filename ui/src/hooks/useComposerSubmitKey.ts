import { useContext, useEffect, useState } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

let detachedClient: QueryClient | null = null;

const MOBILE_VIEWPORT_QUERY = "(max-width: 767px)";
const COARSE_POINTER_QUERY = "(pointer: coarse)";

function matchesMobileComposerMedia(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(
    window.matchMedia(MOBILE_VIEWPORT_QUERY)?.matches ||
      window.matchMedia(COARSE_POINTER_QUERY)?.matches,
  );
}

export function useIsMobileComposer(mobile?: boolean): boolean {
  const [mediaMobile, setMediaMobile] = useState(matchesMobileComposerMedia);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const viewport = window.matchMedia(MOBILE_VIEWPORT_QUERY);
    const pointer = window.matchMedia(COARSE_POINTER_QUERY);
    if (!viewport && !pointer) return;
    const update = () => setMediaMobile(Boolean(viewport?.matches || pointer?.matches));
    update();
    viewport?.addEventListener?.("change", update);
    pointer?.addEventListener?.("change", update);
    return () => {
      viewport?.removeEventListener?.("change", update);
      pointer?.removeEventListener?.("change", update);
    };
  }, []);

  return Boolean(mobile) || mediaMobile;
}

/** Shared task-composer preference, including isolated previews without a query provider. */
export function useComposerSubmitKey(options?: { mobile?: boolean }): "enter" | "mod-enter" {
  const isMobile = useIsMobileComposer(options?.mobile);
  const contextClient = useContext(QueryClientContext);
  if (!contextClient) detachedClient ??= new QueryClient();
  const { data } = useQuery(
    {
      queryKey: queryKeys.instance.experimentalSettings,
      queryFn: () => instanceSettingsApi.getExperimental(),
      enabled: contextClient != null,
    },
    contextClient ?? detachedClient!,
  );
  if (isMobile) return "mod-enter";
  if (!contextClient) return "enter";
  // Keep plain Enter safe until the saved preference is known on a cold load.
  return !data || data.enableLegacyComposerSubmit === true ? "mod-enter" : "enter";
}
