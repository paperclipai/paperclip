import { lazy, Suspense, useEffect, useState } from "react";
import { useSidebar } from "../context/SidebarContext";

const LazyCommandPalette = lazy(() =>
  import("./CommandPalette").then((module) => ({ default: module.CommandPalette })),
);

/**
 * Lightweight Cmd+K / Ctrl+K listener that defers loading the CommandPalette
 * chunk (and its search/cmdk dependencies) until the user opens the palette.
 */
export function DeferredCommandPalette() {
  const [activated, setActivated] = useState(false);
  const { isMobile, setSidebarOpen } = useSidebar();

  useEffect(() => {
    if (activated) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setActivated(true);
        if (isMobile) setSidebarOpen(false);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [activated, isMobile, setSidebarOpen]);

  if (!activated) return null;

  return (
    <Suspense fallback={null}>
      <LazyCommandPalette initialOpen />
    </Suspense>
  );
}
