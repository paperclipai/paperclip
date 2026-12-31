import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { MessageSquare } from "lucide-react";
import { FloatingMenu } from "./FloatingMenu";

export interface MarginItem {
  id: string;
  position: number;
  isFocused: boolean;
  content: ReactNode;
}

const GAP = 8;
const MARKER_DISTANCE = 20;

export function threadRect(editor: Editor, id: string, position: number): DOMRect | null {
  if (editor.isDestroyed) return null;
  const element = editor.view.dom.querySelector(`[data-thread-id="${CSS.escape(id)}"]`);
  const rect = element?.getClientRects()[0];
  if (rect && rect.height > 0) return rect;
  const { left, top, bottom } = editor.view.coordsAtPos(Math.min(position, editor.state.doc.content.size));
  return new DOMRect(left, top, 1, bottom - top);
}

export function stackCards(
  cards: readonly { id: string; top: number; height: number; isFocused: boolean }[],
): Map<string, number> {
  const sorted = [...cards].sort((left, right) => left.top - right.top);
  const pinned = Math.max(0, sorted.findIndex(({ isFocused }) => isFocused));
  const tops = new Map<string, number>();
  let floor = Number.NEGATIVE_INFINITY;
  for (const card of sorted.slice(pinned)) {
    const top = Math.max(card.top, floor);
    tops.set(card.id, top);
    floor = top + card.height + GAP;
  }
  let ceiling = tops.get(sorted[pinned]?.id ?? "") ?? 0;
  for (const card of sorted.slice(0, pinned).reverse()) {
    const top = Math.min(card.top, ceiling - card.height - GAP);
    tops.set(card.id, top);
    ceiling = top;
  }
  if (ceiling >= 0 || pinned === 0) return tops;
  floor = 0;
  for (const card of sorted) {
    const top = Math.max(tops.get(card.id)!, floor);
    tops.set(card.id, top);
    floor = top + card.height + GAP;
  }
  return tops;
}

function useMeasurement(editor: Editor, host: HTMLElement, measure: () => void) {
  useLayoutEffect(measure);
  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(host);
    editor.on("transaction", schedule);
    return () => {
      observer.disconnect();
      editor.off("transaction", schedule);
      cancelAnimationFrame(frame);
    };
  }, [editor, host, measure]);
}

export function MarginThreads({ editor, host, items }: { editor: Editor; host: HTMLElement; items: readonly MarginItem[] }) {
  const cards = useRef(new Map<string, HTMLElement>());
  const [tops, setTops] = useState<ReadonlyMap<string, number>>(new Map());
  const latest = useRef(items);
  latest.current = items;
  const measure = useCallback(() => {
    const origin = host.getBoundingClientRect().top;
    const next = stackCards(latest.current.flatMap((item) => {
      const rect = threadRect(editor, item.id, item.position);
      if (!rect) return [];
      return [{
        id: item.id,
        top: rect.top - origin,
        height: cards.current.get(item.id)?.offsetHeight ?? 0,
        isFocused: item.isFocused,
      }];
    }));
    setTops((current) =>
      current.size === next.size && [...next].every(([id, top]) => Math.abs((current.get(id) ?? Number.NaN) - top) < 1)
        ? current
        : next,
    );
  }, [editor, host]);
  useMeasurement(editor, host, measure);

  return (
    <div className="document-margin" data-testid="document-margin-comments">
      {items.map((item) => (
        <div
          key={item.id}
          ref={(element) => {
            if (element) cards.current.set(item.id, element);
            else cards.current.delete(item.id);
          }}
          className="document-margin-card"
          data-focused={item.isFocused || undefined}
          style={{ transform: `translateY(${tops.get(item.id) ?? 0}px)`, opacity: tops.has(item.id) ? undefined : 0 }}
        >
          {item.content}
        </div>
      ))}
    </div>
  );
}

export function MarginMarkers({
  editor,
  host,
  items,
  onFocus,
}: {
  editor: Editor;
  host: HTMLElement;
  items: readonly Pick<MarginItem, "id" | "position" | "isFocused">[];
  onFocus: (id: string) => void;
}) {
  const [markers, setMarkers] = useState<{ top: number; ids: string[] }[]>([]);
  const latest = useRef(items);
  latest.current = items;
  const measure = useCallback(() => {
    const origin = host.getBoundingClientRect().top;
    const next: { top: number; ids: string[] }[] = [];
    const placed = latest.current
      .flatMap((item) => {
        const rect = threadRect(editor, item.id, item.position);
        return rect ? [{ id: item.id, top: rect.top - origin }] : [];
      })
      .sort((left, right) => left.top - right.top);
    for (const { id, top } of placed) {
      const previous = next.at(-1);
      if (previous && top - previous.top < MARKER_DISTANCE) previous.ids.push(id);
      else next.push({ top: Math.round(top), ids: [id] });
    }
    setMarkers((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
  }, [editor, host]);
  useMeasurement(editor, host, measure);
  const focused = items.find(({ isFocused }) => isFocused)?.id;

  return markers.map(({ top, ids }) => {
    const label = `${ids.length} ${ids.length === 1 ? "comment" : "comments"}`;
    return (
      <button
        key={ids[0]}
        type="button"
        className="document-margin-marker"
        style={{ top }}
        aria-label={label}
        title={label}
        data-document-marker=""
        onClick={() => onFocus(ids[(focused ? ids.indexOf(focused) + 1 : 0) % ids.length]!)}
      >
        <MessageSquare aria-hidden />
        {ids.length > 1 ? <span>{ids.length}</span> : null}
      </button>
    );
  });
}

export function ThreadPopover({
  editor,
  item,
  onClose,
}: {
  editor: Editor;
  item: Pick<MarginItem, "id" | "position" | "content">;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-document-floating], [data-slot='popover-content'], [data-document-marker], [data-thread-id], [role='menu'], .document-content")) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [onClose]);
  return (
    <FloatingMenu
      anchor={() => threadRect(editor, item.id, item.position)}
      className="w-80 border-0 bg-transparent shadow-none"
      data-testid="document-thread-popover"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div ref={ref} className="max-h-96 overflow-y-auto rounded-lg">{item.content}</div>
    </FloatingMenu>
  );
}
