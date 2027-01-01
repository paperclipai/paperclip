import { createContext, useContext, type ReactNode } from "react";
import { CellMarquee } from "./CellMarquee";

const MarqueeContext = createContext(false);

/** Opt-in overflow treatment; existing production layouts keep their current labels. */
export function TruncatedTextMarqueeProvider({ children }: { children: ReactNode }) {
  return <MarqueeContext.Provider value>{children}</MarqueeContext.Provider>;
}

export function TruncatedText({ children, className, title, as: Tag = "span", marquee, marqueeResetKey }: {
  children: ReactNode;
  className?: string;
  title?: string;
  as?: "span" | "h2" | "p";
  marquee?: boolean;
  marqueeResetKey?: string | number | boolean;
}) {
  const inheritedMarquee = useContext(MarqueeContext);
  const reveal = marquee ?? inheritedMarquee;
  return <Tag className={className} title={reveal ? undefined : title}>{reveal
    ? <CellMarquee cell="truncated-label" interactWithParent tabbable={false} resetKey={marqueeResetKey}>{children}</CellMarquee>
    : children}</Tag>;
}
