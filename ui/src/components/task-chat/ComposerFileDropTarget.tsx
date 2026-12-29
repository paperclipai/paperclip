import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Upload } from "lucide-react";
import {
  COMPOSER_DROP_PANE_SELECTOR,
  FILE_DROP_TARGET_SELECTOR,
} from "../../lib/file-drop-target";
import { cn } from "../../lib/utils";

interface DropTarget {
  element: HTMLSpanElement;
  reset: () => void;
}

const targets: DropTarget[] = [];

const UNAVAILABLE_SELECTOR = '[inert], [hidden], [aria-hidden="true"]';
const DIALOG_SELECTOR =
  '[aria-modal="true"], [role="alertdialog"], dialog[open], [data-slot="dialog-content"], [data-slot="sheet-content"]';

function eventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function topActiveDialog(): Element | null {
  const dialogs = Array.from(document.querySelectorAll(DIALOG_SELECTOR)).filter(
    (dialog) => !dialog.closest(UNAVAILABLE_SELECTOR),
  );
  return dialogs.at(-1) ?? null;
}

function resolveTargetPane(element: HTMLElement, dialog: Element | null): HTMLElement | null {
  const pane = element.closest<HTMLElement>(COMPOSER_DROP_PANE_SELECTOR);
  if (!pane) return null;
  if (dialog && !dialog.contains(pane)) return null;
  return pane;
}

function activeTargetForEvent(
  eventTarget: EventTarget | null,
): { target: DropTarget; pane: HTMLElement | null } | null {
  const el = eventElement(eventTarget);
  if (el?.closest(FILE_DROP_TARGET_SELECTOR)) return null;

  const dialog = topActiveDialog();
  const available = targets.filter(
    (target) =>
      target.element.isConnected &&
      !target.element.parentElement?.closest(UNAVAILABLE_SELECTOR) &&
      (!dialog || dialog.contains(target.element)),
  );
  if (available.length === 0) return null;

  const eventPane = el?.closest<HTMLElement>(COMPOSER_DROP_PANE_SELECTOR) ?? null;
  if (eventPane && (!dialog || dialog.contains(eventPane))) {
    const scoped = available.findLast(
      (target) => resolveTargetPane(target.element, dialog) === eventPane,
    );
    return scoped ? { target: scoped, pane: eventPane } : null;
  }

  const globalTarget = available.findLast(
    (target) => resolveTargetPane(target.element, dialog) === null,
  );
  return globalTarget ? { target: globalTarget, pane: null } : null;
}

function hasFileTransfer(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

export function ComposerFileDropTarget({
  enabled,
  newTask = false,
  onFiles,
}: {
  enabled: boolean;
  newTask?: boolean;
  onFiles: (files: File[]) => void;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const current = useRef({ enabled, onFiles });
  // undefined = not dragging, null = fullscreen overlay on document.body, HTMLElement = pane-scoped overlay
  const [dragPane, setDragPane] = useState<HTMLElement | null | undefined>(undefined);
  useLayoutEffect(() => {
    current.current = { enabled, onFiles };
  });

  useEffect(() => {
    if (!enabled) setDragPane(undefined);
  }, [enabled]);

  useEffect(() => {
    let depth = 0;
    const reset = () => {
      depth = 0;
      setDragPane(undefined);
    };
    const target: DropTarget = { element: marker.current!, reset };
    targets.push(target);
    targets.forEach((item) => item.reset());

    const resolveOwned = (event: DragEvent) => {
      if (!hasFileTransfer(event)) return null;
      const resolved = activeTargetForEvent(event.target);
      return resolved?.target === target ? resolved : null;
    };

    const enter = (event: DragEvent) => {
      const owned = resolveOwned(event);
      if (!owned) {
        reset();
        return;
      }
      event.preventDefault();
      if (!current.current.enabled) return;
      depth += 1;
      setDragPane(owned.pane);
    };

    const over = (event: DragEvent) => {
      const owned = resolveOwned(event);
      if (!owned) {
        reset();
        return;
      }
      event.preventDefault();
      event.dataTransfer!.dropEffect = current.current.enabled ? "copy" : "none";
      if (current.current.enabled) {
        depth = Math.max(depth, 1);
        setDragPane(owned.pane);
      } else {
        setDragPane(undefined);
      }
    };

    const leave = (event: DragEvent) => {
      const owned = resolveOwned(event);
      if (!owned) return;
      depth = Math.max(0, depth - 1);
      const related = event.relatedTarget;
      const leftPane =
        owned.pane !== null &&
        related instanceof Node &&
        !owned.pane.contains(related);
      if (
        depth === 0 ||
        leftPane ||
        (!related && event.target === document.documentElement)
      ) {
        reset();
      }
    };

    const drop = (event: DragEvent) => {
      const owned = resolveOwned(event);
      reset();
      if (!owned) return;
      event.preventDefault();
      event.stopPropagation();
      if (!current.current.enabled) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) current.current.onFiles(files);
    };

    document.addEventListener("dragenter", enter, true);
    document.addEventListener("dragover", over, true);
    document.addEventListener("dragleave", leave, true);
    document.addEventListener("drop", drop, true);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    return () => {
      const index = targets.indexOf(target);
      if (index !== -1) targets.splice(index, 1);
      document.removeEventListener("dragenter", enter, true);
      document.removeEventListener("dragover", over, true);
      document.removeEventListener("dragleave", leave, true);
      document.removeEventListener("drop", drop, true);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, []);

  const scopedPane = dragPane && dragPane.isConnected ? dragPane : null;
  const overlayVisible = dragPane !== undefined && enabled;

  return (
    <>
      <span ref={marker} hidden />
      {overlayVisible
        ? createPortal(
            <div
              data-testid="composer-file-drop-overlay"
              role="status"
              className={cn(
                "pointer-events-none inset-0 z-50 flex items-center justify-center bg-background/80 p-6 backdrop-blur-(--blur-1px)",
                scopedPane ? "absolute" : "fixed",
              )}
            >
              <div className="flex h-full w-full flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-primary bg-primary/5 p-4 text-center text-foreground">
                <Upload className="h-10 w-10 text-primary" aria-hidden />
                <p className="text-xl font-semibold">Drop files to attach</p>
                <p className="text-sm text-muted-foreground">
                  {newTask
                    ? "Add images and files to your new task"
                    : "Add images and files to your message"}
                </p>
              </div>
            </div>,
            scopedPane ?? document.body,
          )
        : null}
    </>
  );
}
