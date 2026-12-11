import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { History, X } from "lucide-react";
import { useCurrentAccountGuard } from "@/hooks/useAccountBoundMutation";
import { useMobileEntityPickerViewportStyle } from "@/hooks/useMobileEntityPickerViewportStyle";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import type { MarkdownEditorRef } from "../MarkdownEditor";
import type { useTaskChatInputHistory } from "./useTaskChatInputHistory";

export function useTouchHistoryPanel(key: string | null) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const choice = useRef<{ key: string; id: string } | null>(null);
  const open = key !== null && openKey === key;
  useLayoutEffect(() => {
    choice.current = null;
    setOpenKey(null);
    return () => { choice.current = null; };
  }, [key]);
  return {
    open, choice, listEnabled: open || choice.current?.key === key,
    setOpen(open: boolean) { setOpenKey(open ? key : null); },
  };
}

export function ComposerTouchHistoryMenu({ historyKey, panel, inputHistory, editorRef }: {
  historyKey: string;
  panel: ReturnType<typeof useTouchHistoryPanel>;
  inputHistory: ReturnType<typeof useTaskChatInputHistory>;
  editorRef: RefObject<MarkdownEditorRef | null>;
}) {
  const { open: historyOpen, choice: historyChoice } = panel;
  const isCurrentAccount = useCurrentAccountGuard();
  const historyViewportStyle = useMobileEntityPickerViewportStyle();
  return (
    <Dialog open={historyOpen} onOpenChange={open => {
      if (open) inputHistory.cancel();
      panel.setOpen(open);
    }}>
      <DialogTrigger asChild>
        <button type="button" aria-label="History"
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <History className="size-4" aria-hidden />
        </button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} showCloseButton={false} style={historyViewportStyle}
        className={cn("composer-mobile-dialog flex flex-col translate-y-0 gap-0 overflow-hidden p-0 md:translate-y-0", ANALYTICS_MASK_CLASS)}
        onCloseAutoFocus={event => {
          const choice = historyChoice.current;
          historyChoice.current = null;
          if (!choice || choice.key !== historyKey || !isCurrentAccount()) return;
          const entry = inputHistory.list.find(row => row.id === choice.id);
          if (!entry || !editorRef.current?.appendDraftMarkdown) return;
          event.preventDefault();
          editorRef.current.appendDraftMarkdown(entry.body);
        }}>
        <div className="flex shrink-0 items-center gap-2 px-3 py-2">
          <DialogTitle className="flex-1 text-sm font-medium">History</DialogTitle>
          <DialogClose asChild>
            <button type="button" aria-label="Close history" className="grid size-11 place-items-center rounded-md text-muted-foreground hover:bg-accent">
              <X className="size-4" aria-hidden />
            </button>
          </DialogClose>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-2 pt-0">
          {inputHistory.list.map(entry => (
            <button key={entry.id} type="button" onClick={() => {
              historyChoice.current = { key: historyKey, id: entry.id };
              panel.setOpen(false);
            }} className="flex min-h-11 w-full items-center rounded-md px-2 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <span className="line-clamp-3 whitespace-pre-wrap break-all">{entry.body}</span>
            </button>
          ))}
          {inputHistory.listLoading ? <p role="status" className="p-2 text-sm text-muted-foreground">Loading</p> : null}
          {inputHistory.listError ? <p role="alert" className="p-2 text-sm text-destructive">Could not load history</p> : null}
          {!inputHistory.listLoading && !inputHistory.listError && inputHistory.list.length === 0 && inputHistory.listStarted ? (
            <p className="p-2 text-sm text-muted-foreground">No sent messages yet</p>
          ) : null}
          {!inputHistory.listLoading && (inputHistory.hasOlder || inputHistory.listError) ? (
            <button type="button" onClick={inputHistory.loadListPage} className="min-h-11 w-full rounded-md px-2 text-left text-sm hover:bg-accent">
              {inputHistory.listError ? "Retry" : "Earlier messages"}
            </button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
