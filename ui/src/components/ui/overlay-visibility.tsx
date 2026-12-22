import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

const OverlayVisibilityContext = createContext(true);

export function OverlayVisibilityProvider({
  visible,
  children,
}: {
  visible: boolean;
  children: ReactNode;
}) {
  return (
    <OverlayVisibilityContext.Provider value={visible}>
      {children}
    </OverlayVisibilityContext.Provider>
  );
}

export function useOverlayHostVisible(): boolean {
  return useContext(OverlayVisibilityContext);
}

/**
 * Keeps controlled and uncontrolled Radix overlays closed whenever their host
 * surface is hidden via CSS (such as a persistent sidebar hidden behind a
 * contextual sidebar) without unmounting the host subtree.
 */
export function useHostAwareOverlayProps(
  open: boolean | undefined,
  onOpenChange: ((open: boolean) => void) | undefined,
): {
  open: boolean | undefined;
  dismissKey: number;
} {
  const hostVisible = useOverlayHostVisible();
  const wasVisibleRef = useRef(hostVisible);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const [dismissKey, setDismissKey] = useState(0);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = hostVisible;
    if (!hostVisible && wasVisible) {
      if (open === undefined) {
        setDismissKey((count) => count + 1);
      } else if (open) {
        onOpenChangeRef.current?.(false);
      }
    }
  }, [hostVisible, open]);

  return {
    open: open === undefined ? undefined : hostVisible && open,
    dismissKey,
  };
}
