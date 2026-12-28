import { forwardRef, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { orderItemsBySelectedAndRecent } from "../lib/recent-selections";
import { cn } from "../lib/utils";
import { useMobileEntityPickerViewportStyle } from "../hooks/useMobileEntityPickerViewportStyle";

export interface InlineEntityOption {
  id: string;
  label: string;
  searchText?: string;
}

interface InlineEntitySelectorProps {
  value: string;
  options: InlineEntityOption[];
  placeholder: string;
  noneLabel: string;
  /** Keep the no-selection action before the selected and recent choices. */
  noneAtTop?: boolean;
  /** Keep the no-selection action after the project choices. */
  noneAtEnd?: boolean;
  /** Leave out the no-selection action, for a value that can be changed but not cleared. */
  hideNone?: boolean;
  searchPlaceholder: string;
  emptyMessage: string;
  onChange: (id: string) => void;
  onConfirm?: () => void;
  id?: string;
  className?: string;
  contentClassName?: string;
  renderTriggerValue?: (option: InlineEntityOption | null) => ReactNode;
  renderOption?: (option: InlineEntityOption, isSelected: boolean) => ReactNode;
  recentOptionIds?: string[];
  /** Skip the Portal so the popover stays in the DOM tree (fixes scroll inside Dialogs). */
  disablePortal?: boolean;
  /** Open the popover when the trigger receives keyboard/programmatic focus. */
  openOnFocus?: boolean;
  /** Disable the trigger and prevent the popover from opening. */
  disabled?: boolean;
  /** Optional test id forwarded to the trigger button. */
  triggerTestId?: string;
  /** Optional slot name used by consuming surfaces for scoped presentation rules. */
  triggerDataSlot?: string;
  /** Runtime geometry variables for the portalled mobile picker sheet. */
  contentStyle?: CSSProperties;
  /** Heading for the large mobile selector modal. Defaults to the placeholder. */
  mobileTitle?: string;
  /** Own the scroll lock when this picker portals outside a parent dialog. */
  modal?: boolean;
  /** Optional callback notified when the popover open state changes. */
  onOpenChange?: (open: boolean) => void;
}

const EMPTY_RECENT_OPTION_IDS: string[] = [];

function useMobileSelectorModal() {
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(max-width: 40rem)").matches,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 40rem)");
    const update = () => setMobile(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return mobile;
}

export const InlineEntitySelector = forwardRef<HTMLButtonElement, InlineEntitySelectorProps>(
  function InlineEntitySelector(
    {
      value,
      options,
      placeholder,
      noneLabel,
      noneAtTop = false,
      noneAtEnd = false,
      hideNone = false,
      searchPlaceholder,
      emptyMessage,
      onChange,
      onConfirm,
      id,
      className,
      contentClassName,
      renderTriggerValue,
      renderOption,
      recentOptionIds = EMPTY_RECENT_OPTION_IDS,
      disablePortal,
      openOnFocus = true,
      disabled = false,
      triggerTestId,
      triggerDataSlot,
      contentStyle,
      mobileTitle,
      modal = false,
      onOpenChange,
    },
    ref,
  ) {
    const [open, setOpen] = useState(false);
    const openRef = useRef(false);
    const updateOpen = useCallback(
      (next: boolean) => {
        if (openRef.current === next) return;
        openRef.current = next;
        setOpen(next);
        onOpenChange?.(next);
      },
      [onOpenChange],
    );
    const [query, setQuery] = useState("");
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const mobileSelectorModal = useMobileSelectorModal();
    const mobileViewportStyle = useMobileEntityPickerViewportStyle();
    const highlightedIndexRef = useRef(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const shouldPreventCloseAutoFocusRef = useRef(false);
    const suppressNextTriggerFocusRef = useRef(false);
    const isPointerDownRef = useRef(false);

    const allOptions = useMemo<InlineEntityOption[]>(() => {
      if (hideNone) return orderItemsBySelectedAndRecent([...options], value, recentOptionIds);
      const baseOptions = [{ id: "", label: noneLabel, searchText: noneLabel }, ...options];
      const ordered = orderItemsBySelectedAndRecent(baseOptions, value, recentOptionIds);
      if (noneAtTop) return [baseOptions[0]!, ...ordered.filter((option) => option.id)];
      return noneAtEnd ? [...ordered.filter((option) => option.id), baseOptions[0]!] : ordered;
    }, [hideNone, noneAtEnd, noneAtTop, noneLabel, options, recentOptionIds, value]);

    const filteredOptions = useMemo(() => {
      const term = query.trim().toLowerCase();
      if (!term) return allOptions;
      return allOptions.filter((option) => {
        if (noneAtTop && !option.id) return true;
        const haystack = `${option.label} ${option.searchText ?? ""}`.toLowerCase();
        return haystack.includes(term);
      });
    }, [allOptions, noneAtTop, query]);

    const currentOption = options.find((option) => option.id === value) ?? null;

    const setHighlightedIndexValue = useCallback((next: number | ((current: number) => number)) => {
      const resolved = typeof next === "function" ? next(highlightedIndexRef.current) : next;
      highlightedIndexRef.current = resolved;
      setHighlightedIndex(resolved);
    }, []);

    useEffect(() => {
      if (!open) return;
      const firstSearchResultIndex = noneAtTop && query.trim()
        ? filteredOptions.findIndex((option) => option.id)
        : -1;
      const selectedIndex = filteredOptions.findIndex((option) => option.id === value);
      setHighlightedIndexValue(
        firstSearchResultIndex >= 0 ? firstSearchResultIndex : selectedIndex >= 0 ? selectedIndex : 0,
      );
    }, [filteredOptions, noneAtTop, open, query, setHighlightedIndexValue, value]);

    const commitSelection = (index: number, moveNext: boolean) => {
      const option = filteredOptions[index] ?? filteredOptions[0];
      if (option) onChange(option.id);
      shouldPreventCloseAutoFocusRef.current = moveNext;
      updateOpen(false);
      setQuery("");
      if (moveNext && onConfirm) {
        requestAnimationFrame(() => {
          onConfirm();
        });
      }
    };

    return (
      <Popover
        // Portalled mobile sheets and modal callers need their own scroll lock
        // so a parent dialog does not cancel wheel or touch events in the list.
        modal={mobileSelectorModal || modal}
        open={open}
        onOpenChange={(next) => {
          if (disabled) return;
          updateOpen(next);
          if (!next) setQuery("");
        }}
      >
        <PopoverTrigger asChild>
          <button
            ref={ref}
            id={id}
            type="button"
            disabled={disabled}
            data-testid={triggerTestId}
            data-slot={triggerDataSlot}
            className={cn(
              "inline-flex min-w-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-sm font-medium text-foreground transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:pointer-events-none",
              className,
            )}
            onPointerDown={() => { isPointerDownRef.current = true; }}
            onFocus={() => {
              if (disabled) return;
              if (openOnFocus && !isPointerDownRef.current && !suppressNextTriggerFocusRef.current) updateOpen(true);
              isPointerDownRef.current = false;
              suppressNextTriggerFocusRef.current = false;
            }}
          >
            {renderTriggerValue
              ? renderTriggerValue(currentOption)
              : (currentOption?.label ?? <span className="text-muted-foreground">{placeholder}</span>)}
          </button>
        </PopoverTrigger>
        <PopoverContent
          data-mobile-entity-picker=""
          aria-label={mobileTitle ?? placeholder}
          align="start"
          side="bottom"
          collisionPadding={16}
          className={cn("w-(--sz-calc-6) p-1", contentClassName)}
          disablePortal={disablePortal && !mobileSelectorModal}
          style={{ ...mobileViewportStyle, ...contentStyle }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (!shouldPreventCloseAutoFocusRef.current) {
              // Radix returns focus to the trigger on Escape/outside dismissal.
              // That focus must not immediately reopen the picker.
              suppressNextTriggerFocusRef.current = true;
              // Non-modal outside dismissal may keep focus on the clicked
              // element instead. Limit suppression to Radix's synchronous restore.
              queueMicrotask(() => { suppressNextTriggerFocusRef.current = false; });
              return;
            }
            event.preventDefault();
            shouldPreventCloseAutoFocusRef.current = false;
          }}
        >
          <div data-mobile-entity-picker-header="" className="hidden items-center justify-between border-b border-border px-4 py-3">
            <span className="text-base font-semibold text-foreground">{mobileTitle ?? placeholder}</span>
            <button
              type="button"
              className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Close selector"
              onClick={() => {
                shouldPreventCloseAutoFocusRef.current = true;
                updateOpen(false);
              }}
            >
              <X className="size-5" />
            </button>
          </div>
          <div className="flex items-center gap-2 border-b border-border px-2">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <input
              ref={inputRef}
              className="min-w-0 flex-1 bg-transparent py-2 text-base outline-none placeholder:text-muted-foreground/60 md:text-sm"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  event.stopPropagation();
                  setHighlightedIndexValue((current) =>
                    filteredOptions.length === 0 ? 0 : (current + 1) % filteredOptions.length,
                  );
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  event.stopPropagation();
                  setHighlightedIndexValue((current) => {
                    if (filteredOptions.length === 0) return 0;
                    return current <= 0 ? filteredOptions.length - 1 : current - 1;
                  });
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  commitSelection(highlightedIndexRef.current, true);
                  return;
                }
                if (event.key === "Tab" && !event.shiftKey) {
                  event.preventDefault();
                  event.stopPropagation();
                  commitSelection(highlightedIndexRef.current, true);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  updateOpen(false);
                }
              }}
            />
          </div>
          <div data-mobile-entity-picker-list="" className="max-h-56 overflow-y-auto overscroll-contain py-1 touch-pan-y">
            {filteredOptions.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">{emptyMessage}</p>
            ) : (
              filteredOptions.map((option, index) => {
                const isSelected = option.id === value;
                const isHighlighted = index === highlightedIndex;
                return (
                  <button
                    key={option.id || "__none__"}
                    type="button"
                    className={cn(
                      "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm touch-manipulation",
                      noneAtEnd && !option.id && "mt-1 rounded-none border-t border-border",
                      isHighlighted && "bg-accent",
                    )}
                    onMouseEnter={() => setHighlightedIndexValue(index)}
                    onClick={() => commitSelection(index, true)}
                  >
                    {renderOption ? renderOption(option, isSelected) : <span className="truncate">{option.label}</span>}
                    <Check className={cn("ml-auto h-3.5 w-3.5 text-muted-foreground", isSelected ? "opacity-100" : "opacity-0")} />
                  </button>
                );
              })
            )}
          </div>
        </PopoverContent>
      </Popover>
    );
  },
);
