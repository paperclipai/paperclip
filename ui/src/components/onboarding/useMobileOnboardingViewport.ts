import { useSyncExternalStore } from "react";

const DESKTOP_WIDTH = "(min-width: 40rem)";

function subscribeToViewport(notify: () => void) {
  const query = window.matchMedia?.(DESKTOP_WIDTH);
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
}

export function useMobileOnboardingViewport() {
  return useSyncExternalStore(
    subscribeToViewport,
    () => window.matchMedia?.(DESKTOP_WIDTH).matches === false,
    () => false,
  );
}
