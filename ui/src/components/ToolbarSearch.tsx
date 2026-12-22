import { useImperativeHandle, useRef, type KeyboardEvent, type Ref } from "react";
import { Command } from "cmdk";
import { uiRefresh } from "@/lib/ui-refresh";
import { Search, X } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/** Shared collection search field: one surface, focus ring and clear affordance. */
export function ToolbarSearch({ query, onQueryChange, label, placeholder, clearLabel = "Clear search", inputRef, inputType = "text", maxLength, pageSearchTarget, command }: {
  query: string;
  onQueryChange: (value: string) => void;
  label: string;
  placeholder: string;
  clearLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
  inputType?: "text" | "search";
  maxLength?: number;
  pageSearchTarget?: boolean;
  command?: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(uiRefresh ? inputRef : undefined, () => field.current!, []);
  function clear() {
    onQueryChange("");
    if (uiRefresh) field.current?.focus();
  }
  const fieldProps = {
    ref: uiRefresh ? field : inputRef,
    "aria-label": label,
    placeholder,
    maxLength,
    value: query,
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      if (uiRefresh && query && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        clear();
      }
    },
  };
  return <div className="design-task-search" data-toolbar-search>
    <Search aria-hidden />
    {command ? <Command.Input {...fieldProps} onValueChange={onQueryChange} className="placeholder:text-muted-foreground" /> : <Input
      {...fieldProps}
      type={inputType}
      enterKeyHint={inputType === "search" ? "search" : undefined}
      data-page-search-target={pageSearchTarget}
      onChange={event => onQueryChange(event.target.value)}
    />}
    {query && <Button type="button" variant="ghost" size="icon-xs" data-toolbar-clear aria-label={clearLabel} onClick={clear}><X aria-hidden /></Button>}
  </div>;
}
