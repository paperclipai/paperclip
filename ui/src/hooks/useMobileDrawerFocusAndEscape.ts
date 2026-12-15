import { useEffect, useRef, type RefObject } from "react";

export function useMobileDrawerFocusAndEscape({
  isMobile,
  sidebarOpen,
  setSidebarOpen,
  drawerRef,
  shellRef,
  pathname,
}: {
  isMobile: boolean;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  drawerRef: RefObject<HTMLDivElement | null>;
  shellRef: RefObject<HTMLDivElement | null>;
  pathname: string;
}) {
  const wasOpenRef = useRef(isMobile && sidebarOpen);
  const prevPathnameRef = useRef(pathname);

  useEffect(() => {
    if (!isMobile || !sidebarOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="popover-content"]')
      ) {
        return;
      }
      event.preventDefault();
      setSidebarOpen(false);
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isMobile, sidebarOpen, setSidebarOpen]);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    const prevPathname = prevPathnameRef.current;
    const isNowOpen = isMobile && sidebarOpen;
    wasOpenRef.current = isNowOpen;
    prevPathnameRef.current = pathname;

    if (!wasOpen || isNowOpen || !isMobile || prevPathname !== pathname) return;

    const active = document.activeElement;
    const focusInDrawer = active instanceof Node && Boolean(drawerRef.current?.contains(active));
    const focusLostToDocument =
      active === null || active === document.body || active === document.documentElement;

    if (focusInDrawer || focusLostToDocument) {
      const trigger = shellRef.current?.querySelector<HTMLElement>('button[aria-label="Open sidebar"]');
      trigger?.focus({ preventScroll: true });
    }
  }, [isMobile, sidebarOpen, pathname, drawerRef, shellRef]);
}
