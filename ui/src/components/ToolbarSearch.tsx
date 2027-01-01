import { useImperativeHandle, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type Ref } from "react";
import { Command } from "cmdk";
import { shouldBlurPageSearchOnEnter } from "@/lib/keyboardShortcuts";
import { uiRefresh } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import { Search, X } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/** Shared collection search field: one surface, focus ring and clear affordance.
 *  Pass `expandable` to render a ghost-until-hover search icon that animates open on click. */
export function ToolbarSearch({ query, onQueryChange, onSubmit, label, placeholder, clearLabel = "Clear search", inputRef, inputType = "text", maxLength, pageSearchTarget, blurOnEnter, command, expandable = false, onExpandedChange, size = "default", className }: {
  query: string;
  onQueryChange: (value: string) => void;
  onSubmit?: () => void;
  label: string;
  placeholder: string;
  clearLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
  inputType?: "text" | "search";
  maxLength?: number;
  pageSearchTarget?: boolean;
  blurOnEnter?: boolean;
  command?: boolean;
  expandable?: boolean;
  /** Lets a toolbar make room while an expandable field is open. */
  onExpandedChange?: (expanded: boolean) => void;
  size?: "default" | "compact";
  className?: string;
}) {
  const field = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const isExpanded = !expandable || expanded || query.length > 0;
  useLayoutEffect(() => { onExpandedChange?.(isExpanded); }, [isExpanded, onExpandedChange]);
  const shouldBlurOnEnter = blurOnEnter ?? Boolean(pageSearchTarget && !command);
  useImperativeHandle(uiRefresh || expandable ? inputRef : undefined, () => field.current!, []);

  function clear() {
    if (expandable) setExpanded(true);
    onQueryChange("");
    if (uiRefresh || expandable) field.current?.focus();
  }

  function openSearch() {
    setExpanded(true);
    queueMicrotask(() => field.current?.focus());
  }

  function handleContainerFocus(event: FocusEvent<HTMLDivElement>) {
    if (!expandable) return;
    if (event.target === field.current) {
      setExpanded(true);
    }
  }

  function handleContainerBlur(event: FocusEvent<HTMLDivElement>) {
    if (!expandable) return;
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    if (!query) {
      setExpanded(false);
    }
  }

  const fieldProps = {
    ref: uiRefresh || expandable ? field : inputRef,
    "aria-label": label,
    placeholder,
    maxLength,
    value: query,
    tabIndex: isExpanded ? undefined : -1,
    "aria-hidden": !isExpanded || undefined,
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
        onSubmit?.();
      }
      if (shouldBlurOnEnter && shouldBlurPageSearchOnEnter({ key: event.key, isComposing: event.nativeEvent.isComposing })) {
        event.preventDefault();
        event.currentTarget.blur();
        return;
      }
      if (event.key === "Escape" && !event.nativeEvent.isComposing) {
        if ((uiRefresh || expandable) && query) {
          event.stopPropagation();
          clear();
          return;
        }
        if (expandable && !query) {
          event.stopPropagation();
          setExpanded(false);
          queueMicrotask(() => triggerRef.current?.focus());
        }
      }
    },
  };

  return (
    <div
      className={cn("design-task-search", className)}
      data-toolbar-search
      data-toolbar-search-expandable={expandable ? "true" : undefined}
      data-toolbar-search-size={size === "compact" ? "compact" : undefined}
      data-expanded={expandable ? (isExpanded ? "true" : "false") : undefined}
      onFocus={handleContainerFocus}
      onBlur={handleContainerBlur}
    >
      {expandable ? (
        <button
          ref={triggerRef}
          type="button"
          data-toolbar-search-trigger
          data-toolbar-icon-bare
          data-page-search-target={pageSearchTarget && !isExpanded ? "true" : undefined}
          aria-label={label}
          aria-expanded={isExpanded}
          title={label}
          tabIndex={isExpanded ? -1 : 0}
          onClick={openSearch}
        >
          <Search aria-hidden />
        </button>
      ) : (
        <Search aria-hidden />
      )}
      {command ? (
        <Command.Input {...fieldProps} onValueChange={onQueryChange} className="placeholder:text-muted-foreground" />
      ) : (
        <Input
          {...fieldProps}
          type={inputType}
          data-page-search-target={pageSearchTarget && isExpanded ? "true" : undefined}
          onChange={event => onQueryChange(event.target.value)}
        />
      )}
      {query && isExpanded && (
        <Button type="button" variant="ghost" size="icon-xs" data-toolbar-clear aria-label={clearLabel} onClick={clear}>
          <X aria-hidden />
        </Button>
      )}
    </div>
  );
}
