import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { ChevronLeft, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { taskChatComposerSurfaceClasses } from "./composer-surface";
import { useTaskChatComposerTakeoverActions } from "./TaskChatComposerTakeoverContext";
import { TaskChatRichInput } from "./TaskChatRichInput";

/**
 * Applies the state change that opens a card's text field and focuses the
 * field before the tap ends: iOS opens its keyboard only for such a focus.
 */
export function openTakeoverField(change: () => void) {
  flushSync(change);
}

/**
 * A pending card's text field, shown in place of the message box. The card
 * stays above it and keeps the state; only the field moves.
 */
export function TaskChatComposerTakeoverField({
  fieldKey,
  label,
  summary,
  error,
  submitLabel,
  submitDisabled = false,
  submitting = false,
  backDisabled = false,
  onSubmit,
  onBack,
  onSkip,
  input,
}: {
  /** Changes when the open field starts to edit something else. */
  fieldKey: string;
  label: ReactNode;
  /** What the field answers, for the folded card on a phone. */
  summary?: string;
  error?: string | null;
  submitLabel: ReactNode;
  submitDisabled?: boolean;
  submitting?: boolean;
  backDisabled?: boolean;
  onSubmit: () => void;
  /** Closes the field. The caller keeps the text. */
  onBack: () => void;
  /** Leaves an optional answer empty and moves on. */
  onSkip?: () => void;
  input: Omit<ComponentProps<typeof TaskChatRichInput>, "autoFocus" | "footer" | "onSubmit">;
}) {
  const takeover = useTaskChatComposerTakeoverActions();
  const slot = takeover?.fieldSlot ?? null;
  const setField = takeover?.setField;
  const mobile = takeover?.mobile ?? false;
  const labelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);

  useLayoutEffect(() => {
    if (slot) setField?.({ summary, focused });
  }, [focused, setField, slot, summary]);
  useLayoutEffect(() => () => setField?.(null), [setField]);
  useLayoutEffect(() => {
    rootRef.current
      ?.querySelector<HTMLElement>("textarea, [contenteditable='true']")
      ?.focus({ preventScroll: true });
  }, [fieldKey, slot]);

  if (!slot) return null;

  function back() {
    if (backDisabled || submitting) return;
    flushSync(onBack);
    takeover?.focusMessage();
  }
  function submit() {
    if (!submitDisabled && !submitting) onSubmit();
  }

  return createPortal(
    <div
      ref={rootRef}
      role="group"
      aria-labelledby={labelId}
      data-testid="task-chat-composer-takeover-field"
      className={cn(taskChatComposerSurfaceClasses(mobile, true), "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:-outline-offset-2 has-[textarea:focus-visible]:outline-ring")}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      onKeyDown={(event) => {
        // An open mention menu handles its own Escape.
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        back();
      }}
    >
      <p id={labelId} className="mb-1 text-xs font-medium text-foreground">
        {label}
      </p>
      <TaskChatRichInput
        key={fieldKey}
        ariaLabelledBy={labelId}
        {...input}
        onSubmit={submit}
        footer={
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={cn("-ml-2 text-muted-foreground hover:text-foreground", mobile && "h-11")}
              disabled={backDisabled || submitting}
              onClick={back}
              aria-label="Back to message"
            >
              <ChevronLeft aria-hidden />
              {/* With Skip in the row, the full label does not fit on a phone. */}
              {mobile && onSkip ? "Message" : "Back to message"}
            </Button>
            <div className="ml-auto flex min-w-0 max-w-full items-center gap-1">
              {onSkip ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn(mobile && "h-11")}
                  disabled={backDisabled || submitting}
                  onClick={onSkip}
                >
                  Skip
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                className={cn(mobile && "h-auto min-h-11 max-w-full shrink py-1 whitespace-normal")}
                disabled={submitDisabled || submitting}
                onClick={submit}
              >
                {submitting ? <Loader2 aria-hidden className="size-4 animate-spin" /> : null}
                {submitLabel}
              </Button>
            </div>
          </>
        }
        error={error}
      />
    </div>,
    slot,
  );
}
