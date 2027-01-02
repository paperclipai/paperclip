import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useComposerSubmitKey } from "@/hooks/useComposerSubmitKey";
import type { ComposerSubmitKey } from "@/lib/composer-submit";
import { commandKeyLabel, enterKeyLabel, sidebarShortcutModifiers, sidebarShortcutSymbol } from "@/lib/keyboardShortcuts";

interface ShortcutEntry {
  keys: string[];
  label: string;
  /** Render keys as a simultaneous chord (joined with "+") rather than a
   *  "then" sequence. */
  combo?: boolean;
}

interface ShortcutSection {
  title: string;
  shortcuts: ShortcutEntry[];
}

function hasSidebarNumberShortcuts(coordinatorWorkspace: boolean) {
  return coordinatorWorkspace && sidebarShortcutModifiers().length > 0;
}

function buildSections(coordinatorDecisions: boolean, submitKey: ComposerSubmitKey): ShortcutSection[] {
  const modKey = commandKeyLabel();
  const enterKey = enterKeyLabel();
  const decisionsShortcuts: ShortcutEntry[] = coordinatorDecisions
    ? [
        { keys: ["j"], label: "Move down" },
        { keys: ["↓"], label: "Move down" },
        { keys: ["k"], label: "Move up" },
        { keys: ["↑"], label: "Move up" },
        { keys: [modKey, enterKey], label: "Run primary card action", combo: true },
        { keys: [enterKey], label: "Preview artifact or open decision" },
        { keys: ["o"], label: "Open linked task" },
        { keys: ["y"], label: "Archive selected card" },
        { keys: ["u"], label: "Undo last archive" },
        { keys: ["m"], label: "Open card actions menu" },
        { keys: ["Esc"], label: "Clear selection" },
        { keys: [modKey], label: "Hold to show button shortcut badges" },
      ]
    : [
        { keys: ["j"], label: "Move down" },
        { keys: ["↓"], label: "Move down" },
        { keys: ["k"], label: "Move up" },
        { keys: ["↑"], label: "Move up" },
        { keys: [enterKey], label: "Expand or collapse decision" },
        { keys: ["x"], label: "Dismiss decision" },
        { keys: ["y"], label: "Dismiss decision" },
      ];
  return [
    {
      title: "Writing messages",
      shortcuts: submitKey === "mod-enter"
        ? [
            { keys: [modKey, enterKey], label: "Send", combo: true },
            { keys: [enterKey], label: "New line" },
          ]
        : [
            { keys: [enterKey], label: "Send" },
            { keys: ["Shift", enterKey], label: "New line", combo: true },
          ],
    },
    {
      title: "Inbox",
      shortcuts: [
        { keys: ["j"], label: "Move down" },
        { keys: ["↓"], label: "Move down" },
        { keys: ["k"], label: "Move up" },
        { keys: ["↑"], label: "Move up" },
        { keys: ["←"], label: "Collapse selected group" },
        { keys: ["→"], label: "Expand selected group" },
        { keys: [enterKey], label: "Open selected item" },
        { keys: ["a"], label: "Archive item" },
        { keys: ["y"], label: "Archive item" },
        { keys: ["r"], label: "Mark as read" },
        { keys: ["U"], label: "Mark as unread" },
      ],
    },
    {
      title: "Task detail",
      shortcuts: [
        { keys: ["y"], label: "Quick-archive back to inbox" },
        { keys: ["g", "i"], label: "Go to inbox" },
        { keys: ["g", "c"], label: "Focus comment composer" },
        { keys: ["s", "d"], label: "Set status to Done" },
        { keys: ["s", "t"], label: "Set status to Todo" },
        { keys: ["s", "p"], label: "Set status to In progress" },
        { keys: ["s", "r"], label: "Set status to In review" },
        { keys: ["s", "b"], label: "Set status to Blocked" },
      ],
    },
    {
      title: "Decisions",
      shortcuts: decisionsShortcuts,
    },
    {
      title: "Global",
      shortcuts: [
        { keys: ["/"], label: "Search current page or quick search" },
        { keys: ["c"], label: "New task" },
        ...(hasSidebarNumberShortcuts(coordinatorDecisions)
          ? [{ keys: [sidebarShortcutSymbol(), "1–9"], label: "Open pinned agent, project or task", combo: true }]
          : []),
        { keys: ["["], label: "Toggle sidebar" },
        { keys: ["]"], label: "Toggle panel" },
        { keys: ["?"], label: "Show keyboard shortcuts" },
      ],
    },
  ];
}

function KeyCap({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-6 min-w-6 items-center justify-center rounded border border-border bg-muted px-1.5 font-mono text-xs font-medium text-foreground shadow-(--shadow-extract-10)">
      {children}
    </kbd>
  );
}

export function KeyboardShortcutsCheatsheetContent({
  coordinatorDecisions = true,
}: {
  coordinatorDecisions?: boolean;
} = {}) {
  const sections = buildSections(coordinatorDecisions, useComposerSubmitKey());
  return (
    <>
      <div className="max-h-(--sz-70vh) overflow-y-auto divide-y divide-border border-t border-border">
        {sections.map((section) => (
          <div key={section.title} className="px-5 py-3">
            <h3 className="mb-2 text-(length:--text-micro) font-semibold uppercase tracking-wider text-muted-foreground">
              {section.title}
            </h3>
            <div className="space-y-1.5">
              {section.shortcuts.map((shortcut) => (
                <div
                  key={shortcut.label + shortcut.keys.join()}
                  className="flex items-center justify-between gap-4"
                >
                  <span className="text-sm text-foreground/90">{shortcut.label}</span>
                  <div className="flex items-center gap-1">
                    {shortcut.keys.map((key, i) => (
                      <span key={key} className="flex items-center gap-1">
                        {i > 0 && (
                          <span className="text-xs text-muted-foreground">
                            {shortcut.combo ? "+" : "then"}
                          </span>
                        )}
                        <KeyCap>{key}</KeyCap>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="border-t border-border px-5 py-3">
        <p className="text-xs text-muted-foreground">
          Press <KeyCap>Esc</KeyCap> to close &middot; Shortcuts are disabled in text fields
          {hasSidebarNumberShortcuts(coordinatorDecisions) && `, except ${sidebarShortcutSymbol()}+1–9`}
        </p>
      </div>
    </>
  );
}

export function KeyboardShortcutsCheatsheet({
  open,
  onOpenChange,
  coordinatorDecisions = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  coordinatorDecisions?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md gap-0 p-0 overflow-hidden" showCloseButton={false}>
        <DialogHeader className="px-5 pt-5 pb-3">
          <DialogTitle className="text-base">Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <KeyboardShortcutsCheatsheetContent coordinatorDecisions={coordinatorDecisions} />
      </DialogContent>
    </Dialog>
  );
}
