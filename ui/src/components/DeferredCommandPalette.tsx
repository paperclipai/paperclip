import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useSidebar } from "../context/SidebarContext";

const LazyCommandPalette = lazy(() =>
  import("./CommandPalette").then((module) => ({ default: module.CommandPalette })),
);

/**
 * Lightweight Cmd+K / Ctrl+K listener that defers loading the CommandPalette
 * chunk (and its search/cmdk dependencies) until the user opens the palette.
 * Keeps preventing the browser shortcut until CommandPalette has mounted and
 * installed its own keydown handler.
 */
export function DeferredCommandPalette() {
  const [activated, setActivated] = useState(false);
  const [paletteMounted, setPaletteMounted] = useState(false);
  const { isMobile, setSidebarOpen } = useSidebar();

  const handlePaletteMounted = useCallback(() => {
    setPaletteMounted(true);
  }, []);

  useEffect(() => {
    if (paletteMounted) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.altKey) {
        e.preventDefault();
        setActivated(true);
        if (isMobile) setSidebarOpen(false);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [paletteMounted, isMobile, setSidebarOpen]);

  if (!activated) return null;

  return (
    <Suspense fallback={null}>
      <LazyCommandPalette initialOpen onMounted={handlePaletteMounted} />
    </Suspense>
  );
}
