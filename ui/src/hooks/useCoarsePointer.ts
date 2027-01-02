import { useEffect, useState } from "react";

const COARSE_POINTER_QUERY = "(pointer: coarse)";

function readCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(COARSE_POINTER_QUERY).matches;
}

/**
 * Tracks whether the primary pointer is coarse (touch devices like phones and tablets).
 */
export function useCoarsePointer(): boolean {
  const [isCoarse, setIsCoarse] = useState(readCoarsePointer);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(COARSE_POINTER_QUERY);
    setIsCoarse(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsCoarse(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return isCoarse;
}
