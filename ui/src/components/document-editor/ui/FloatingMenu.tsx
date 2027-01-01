import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { uiStyle } from "@/lib/ui-refresh";

const EDGE = 8;

export function FloatingMenu({
  anchor,
  placement = "bottom",
  className,
  children,
  ...props
}: {
  anchor: () => DOMRect | null;
  placement?: "top" | "bottom";
  className?: string;
  children: ReactNode;
} & Omit<React.ComponentProps<"div">, "children">) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const [container, setContainer] = useState<Element | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    setContainer(markerRef.current?.closest("[role='dialog']") ?? document.body);
  }, []);

  useLayoutEffect(() => {
    const place = () => {
      const element = ref.current;
      const rect = anchor();
      if (!element || !rect) return;
      const { width, height, left: shownLeft, top: shownTop } = element.getBoundingClientRect();
      const originLeft = shownLeft - element.offsetLeft;
      const originTop = shownTop - element.offsetTop;
      const wantsTop = placement === "top";
      const above = rect.top - height - EDGE;
      const below = rect.bottom + EDGE;
      const fitsAbove = above >= EDGE;
      const fitsBelow = below + height <= window.innerHeight - EDGE;
      const top = wantsTop ? (fitsAbove || !fitsBelow ? above : below) : fitsBelow || !fitsAbove ? below : above;
      const center = wantsTop ? rect.left + rect.width / 2 - width / 2 : rect.left;
      const left = Math.max(EDGE, Math.min(center, window.innerWidth - width - EDGE));
      const next = { left: Math.round(left - originLeft), top: Math.round(Math.max(EDGE, top) - originTop) };
      setPosition((current) => (current?.left === next.left && current.top === next.top ? current : next));
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  });

  if (!container) return <span ref={markerRef} hidden />;
  return createPortal(
    <div
      {...props}
      ref={ref}
      data-document-floating=""
      className={cn(
        "fixed z-50 max-w-(--doc-floating-max-width) bg-popover text-popover-foreground outline-none",
        uiStyle("rounded-md border shadow-md", "rounded-lg border shadow-(--shadow-menu)"),
        !position && "pointer-events-none opacity-0",
        className,
      )}
      style={position ?? { left: 0, top: 0 }}
    >
      {children}
    </div>,
    container,
  );
}
