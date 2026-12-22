import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** Splits "name.ext" so the name can truncate while the extension stays. */
export function splitName(name: string): [string, string] {
  const match = name.match(/^(.*?)(\.[a-z0-9]+)$/i);
  return match ? [match[1], match[2]] : [name, ""];
}

export const MIDDLE_TRUNCATE_TAIL = 8;

export function splitForMiddle(name: string, tail = MIDDLE_TRUNCATE_TAIL): [string, string] {
  const [stem, ext] = splitName(name);
  if (stem.length <= tail + 3) return ["", name];
  return [stem.slice(0, stem.length - tail), stem.slice(stem.length - tail) + ext];
}

export function fitMiddle(text: string, fits: (candidate: string) => boolean, tail = MIDDLE_TRUNCATE_TAIL): string {
  if (fits(text)) return text;
  const [head, end] = splitForMiddle(text, tail);
  if (!head) return text;
  let low = 0;
  let high = head.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(`${head.slice(0, mid).trimEnd()}…${end}`)) low = mid;
    else high = mid - 1;
  }
  return `${head.slice(0, low).trimEnd()}…${end}`;
}

function MiddleTruncateLines({ text, lines, className, testId }: { text: string; lines: number; className?: string; testId?: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(text);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const measure = measureRef.current;
    if (!box || !measure) return;
    const fit = () => {
      const lineHeight = parseFloat(getComputedStyle(measure).lineHeight) || 20;
      const limit = lineHeight * lines + 1;
      setShown(fitMiddle(text, (candidate) => {
        measure.textContent = candidate;
        return measure.offsetHeight <= limit;
      }));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    return () => observer.disconnect();
  }, [text, lines]);
  return (
    <span ref={boxRef} data-testid={testId} data-middle-truncate className={cn("relative block min-w-0 max-w-full break-words", className)} title={text}>
      <span aria-hidden ref={measureRef} className="pointer-events-none invisible absolute inset-x-0 top-0" />
      {shown}
    </span>
  );
}

export function MiddleTruncate({ text, lines = 1, className, testId }: { text: string; lines?: number; className?: string; testId?: string }) {
  if (lines > 1) return <MiddleTruncateLines text={text} lines={lines} className={className} testId={testId} />;
  const [head, tail] = splitForMiddle(text);
  return (
    <span data-testid={testId} data-middle-truncate className={cn("flex min-w-0 max-w-full", className)} title={text}>
      {head ? <span className="min-w-0 truncate">{head}</span> : null}
      <span className={cn("whitespace-pre", head ? "shrink-0" : "min-w-0 truncate")}>{tail}</span>
    </span>
  );
}
