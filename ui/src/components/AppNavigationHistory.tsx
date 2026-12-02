import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { HotkeyTooltip } from "./HotkeyTooltip";
import { RecentlyViewed } from "./RecentlyViewed";
import { Button } from "./ui/button";

const HistoryContext = createContext<{
  back: boolean;
  forward: boolean;
  go: (delta: -1 | 1) => void;
}>({ back: false, forward: false, go: () => {} });

export function AppNavigationHistoryProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  // BrowserRouter indexes its entries. Start at this app load, so Back
  // cannot leave the app or traverse entries from a different document.
  const index: number = window.history.state?.idx ?? 0;
  const [bounds, setBounds] = useState({ first: index, last: index });
  useLayoutEffect(() => {
    setBounds((previous) => {
      if (index < previous.first || index > previous.last + (action === "PUSH" ? 1 : 0)) {
        return { first: index, last: index };
      }
      return action === "PUSH" && index !== previous.last ? { ...previous, last: index } : previous;
    });
  }, [action, index, location.key]);
  const back = index > bounds.first;
  const forward = index < bounds.last;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || !event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
      if (event.key !== "[" && event.key !== "]") return;
      event.preventDefault();
      if (event.key === "[" && back) navigate(-1);
      if (event.key === "]" && forward) navigate(1);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [back, forward, navigate]);

  return <HistoryContext.Provider value={{ back, forward, go: navigate }}>{children}</HistoryContext.Provider>;
}

export function AppNavigationHistory() {
  const { back, forward, go } = useContext(HistoryContext);
  return (
    <div className="mr-2 flex shrink-0 items-center gap-1" role="group" aria-label="Navigation history">
      <RecentlyViewed />
      <HotkeyTooltip label="Back" keys={["⌘", "["]} side="bottom">
        <span className="inline-flex">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Back" aria-keyshortcuts="Meta+[" disabled={!back} onClick={() => go(-1)}>
            <ChevronLeft aria-hidden />
          </Button>
        </span>
      </HotkeyTooltip>
      <HotkeyTooltip label="Forward" keys={["⌘", "]"]} side="bottom">
        <span className="inline-flex">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Forward" aria-keyshortcuts="Meta+]" disabled={!forward} onClick={() => go(1)}>
            <ChevronRight aria-hidden />
          </Button>
        </span>
      </HotkeyTooltip>
    </div>
  );
}
