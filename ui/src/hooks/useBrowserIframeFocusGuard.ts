import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

function hasExternalFocus(viewportContainer: HTMLElement | null): boolean {
  const activeElement = document.activeElement;
  if (
    !activeElement ||
    activeElement === document.body ||
    activeElement === document.documentElement
  ) {
    return false;
  }
  return !viewportContainer?.contains(activeElement);
}

export function useBrowserIframeFocusGuard({
  active,
  enabled,
  loaded,
  frameRef,
  viewportContainerRef,
}: {
  active: boolean;
  enabled: boolean;
  loaded: boolean;
  frameRef: RefObject<HTMLIFrameElement | null>;
  viewportContainerRef: RefObject<HTMLDivElement | null>;
}) {
  const [guarded, setGuarded] = useState(() => hasExternalFocus(null));
  const guardedRef = useRef(guarded);

  const applyGuard = useCallback(
    (nextGuarded: boolean, focusFrame = false) => {
      const changed = guardedRef.current !== nextGuarded;
      guardedRef.current = nextGuarded;
      const frame = frameRef.current;
      if (frame) {
        frame.inert = nextGuarded;
        if (nextGuarded) {
          frame.setAttribute("inert", "");
        } else {
          frame.removeAttribute("inert");
        }
      }
      if (!nextGuarded) {
        viewportContainerRef.current?.removeAttribute("tabindex");
      }
      if (changed) {
        setGuarded(nextGuarded);
      }
      if (focusFrame) {
        frameRef.current?.focus();
      }
    },
    [frameRef, viewportContainerRef],
  );

  useEffect(() => {
    if (!active || !enabled) return;
    if (hasExternalFocus(viewportContainerRef.current)) {
      applyGuard(true);
    }
    const handleDocumentPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || viewportContainerRef.current?.contains(target)) return;
      applyGuard(true);
    };
    const handleDocumentFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target || viewportContainerRef.current?.contains(target)) return;
      applyGuard(true);
    };
    document.addEventListener("pointerdown", handleDocumentPointerDown, true);
    document.addEventListener("focusin", handleDocumentFocusIn, true);
    return () => {
      document.removeEventListener(
        "pointerdown",
        handleDocumentPointerDown,
        true,
      );
      document.removeEventListener("focusin", handleDocumentFocusIn, true);
    };
  }, [active, enabled, viewportContainerRef, applyGuard]);

  const handleViewportPointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!guardedRef.current || !loaded) return;
      event.preventDefault();
      applyGuard(false, true);
    },
    [loaded, applyGuard],
  );

  const handleViewportFocus = useCallback(
    (event: ReactFocusEvent<HTMLDivElement>) => {
      if (
        event.target !== event.currentTarget ||
        !guardedRef.current ||
        !loaded
      ) {
        return;
      }
      applyGuard(false, true);
    },
    [loaded, applyGuard],
  );

  const iframeInert = !active || guarded;
  const viewportTabIndex = iframeInert && active && loaded ? 0 : undefined;

  return {
    iframeInert,
    viewportTabIndex,
    handleViewportPointerDownCapture,
    handleViewportFocus,
  };
}
