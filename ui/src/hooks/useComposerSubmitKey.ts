import { useEffect, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { composerSubmitKeyLabel, isComposerSubmitEvent, type ComposerSubmitKey } from "@/lib/composer-submit";
import { queryKeys } from "@/lib/queryKeys";
import { useWorkspacePreference } from "./useWorkspacePreference";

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

function useIsMobileComposer(mobile?: boolean): boolean {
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

/**
 * Whether Cmd/Ctrl+Enter is required to send: the person's own choice, else the
 * instance default. Undefined until known.
 */
export function useSubmitWithModEnter() {
  const viewer = useWorkspacePreference();
  const instance = useQuery(
    {
      queryKey: queryKeys.instance.experimentalSettings,
      queryFn: () => instanceSettingsApi.getExperimental(),
      enabled: viewer.attached,
    },
    viewer.client,
  );
  const personal = viewer.preference?.submitWithModEnter ?? null;
  // A signed-in person whose choice could not be read may have opted in.
  const noPersonalChoice = viewer.loaded && (!viewer.userId || viewer.preference !== undefined);
  const value = personal
    ?? (noPersonalChoice && instance.data ? instance.data.enableLegacyComposerSubmit === true : undefined);
  return { viewer, value };
}

/** The key that sends from a multiline input. On mobile, Return always adds a line. */
export function useComposerSubmitKey(options?: { mobile?: boolean }): ComposerSubmitKey {
  const isMobile = useIsMobileComposer(options?.mobile);
  const { viewer, value } = useSubmitWithModEnter();
  if (isMobile) return "mod-enter";
  // Isolated previews without a query provider.
  if (!viewer.attached) return "enter";
  // Keep plain Enter safe until the saved preference is known on a cold load.
  return value === false ? "enter" : "mod-enter";
}

/**
 * Send behavior for a plain `<textarea>`: spread `onKeyDown` and show
 * `shortcutLabel` on the send button. New multiline inputs that send on Enter
 * use this (or pass `useComposerSubmitKey()` to MarkdownEditor's `submitKey`),
 * so they follow the person's setting and the mobile rule.
 */
export function useComposerSubmit<T extends HTMLElement = HTMLTextAreaElement>(
  onSubmit: (event: KeyboardEvent<T>) => void,
  options?: { mobile?: boolean },
) {
  const submitKey = useComposerSubmitKey(options);
  return {
    submitKey,
    shortcutLabel: composerSubmitKeyLabel(submitKey),
    onKeyDown: (event: KeyboardEvent<T>) => {
      if (!isComposerSubmitEvent(event, submitKey)) return;
      event.preventDefault();
      onSubmit(event);
    },
  };
}
