import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { HISTORY_SHORTCUTS, NAV_SHORTCUTS, modKeyLabel, newSessionKeys } from "@/lib/nav-shortcuts";

export interface ShortcutEntry {
  keys: string[];
  label: string;
  /** Render keys as a simultaneous chord (joined with "+") rather than a
   *  "then" sequence. */
  combo?: boolean;
}

export interface ShortcutSection {
  title: string;
  shortcuts: ShortcutEntry[];
}

export function buildSections(): ShortcutSection[] {
  return [
    {
      title: "Global",
      shortcuts: [
        { keys: [modKeyLabel(), "K"], label: "Command menu", combo: true },
        { keys: ["/"], label: "Search current page or quick search" },
        { keys: newSessionKeys(), label: "New session", combo: true },
        { keys: ["q"], label: "Quick add a task (n and c work too)" },
        { keys: ["⇧", "q"], label: "Ramble tasks out loud", combo: true },
        { keys: ["⌥", "Space"], label: "Quick add from anywhere, even mid-typing", combo: true },
        { keys: ["⌥", "⇧", "R"], label: "Quick Ramble from anywhere", combo: true },
        { keys: [modKeyLabel(), "\\"], label: "Collapse or expand sidebar", combo: true },
        { keys: ["["], label: "Collapse or expand sidebar" },
        { keys: ["]"], label: "Toggle panel" },
        ...HISTORY_SHORTCUTS.map(({ key, label }) => ({
          keys: [modKeyLabel(), key],
          label,
          combo: true,
        })),
        { keys: ["?"], label: "Show keyboard shortcuts" },
        { keys: [modKeyLabel(), "⇧", "F"], label: "Send feedback", combo: true },
      ],
    },
    {
      title: "Go to",
      shortcuts: NAV_SHORTCUTS.map((shortcut) => ({
        keys: ["g", shortcut.key],
        label: shortcut.label,
      })),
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
        { keys: ["Enter"], label: "Open selected item" },
        { keys: ["a"], label: "Archive item" },
        { keys: ["y"], label: "Archive item" },
        { keys: ["r"], label: "Mark as read" },
        { keys: ["U"], label: "Mark as unread" },
      ],
    },
    {
      title: "Sessions",
      shortcuts: [
        { keys: [modKeyLabel(), "T"], label: "New session pane", combo: true },
        { keys: [modKeyLabel(), "W"], label: "Close focused pane", combo: true },
      ],
    },
    {
      title: "Task detail",
      shortcuts: [
        { keys: ["y"], label: "Quick-archive back to inbox" },
        { keys: ["g", "i"], label: "Go to inbox" },
        { keys: ["g", "c"], label: "Focus comment composer" },
      ],
    },
    {
      title: "Decisions",
      shortcuts: [
        { keys: ["j"], label: "Move down" },
        { keys: ["↓"], label: "Move down" },
        { keys: ["k"], label: "Move up" },
        { keys: ["↑"], label: "Move up" },
        { keys: ["Enter"], label: "Open or close selected decision" },
        { keys: ["x"], label: "Dismiss selected decision" },
      ],
    },
  ];
}

export function KeyCap({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-input px-1 font-mono text-(length:--text-micro) font-medium text-muted-foreground">
      {children.length === 1 ? children.toUpperCase() : children}
    </kbd>
  );
}

export function KeyboardShortcutsCheatsheetContent() {
  const sections = buildSections();
  return (
    <>
      <div className="divide-y divide-border border-t border-border">
        {sections.map((section) => (
          <div key={section.title} className="px-5 py-3">
            <h3 className="mb-2 text-(length:--text-micro) font-semibold text-muted-foreground">
              {section.title}
            </h3>
            <div className="space-y-1">
              {section.shortcuts.map((shortcut) => (
                <div
                  key={shortcut.label + shortcut.keys.join()}
                  className="flex min-h-6 items-center justify-between gap-4"
                >
                  <span className="text-sm text-foreground">{shortcut.label}</span>
                  <div className="flex items-center gap-1">
                    {shortcut.keys.map((key, i) => (
                      <span key={`${key}-${i}`} className="flex items-center gap-1">
                        {i > 0 && (
                          <span className="text-xs text-(--rf-ink-3)">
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
          Press <KeyCap>Esc</KeyCap> to close &middot; Shortcuts are off while you type in a field
        </p>
      </div>
    </>
  );
}

export function KeyboardShortcutsCheatsheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md max-h-5/6 gap-0 overflow-hidden overflow-y-auto rounded-xl bg-(--rf-raised) p-0 shadow-(--rf-overlay-shadow)"
        showCloseButton={false}
      >
        <DialogHeader className="px-5 pt-5 pb-3">
          <DialogTitle className="text-base">Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <KeyboardShortcutsCheatsheetContent />
      </DialogContent>
    </Dialog>
  );
}
