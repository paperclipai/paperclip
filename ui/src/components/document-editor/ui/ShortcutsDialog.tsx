import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatShortcut } from "./shortcut-label";

const SHORTCUTS: readonly (readonly [string, string])[] = [
  ["Insert a block", "/"],
  ["Mention an agent, person, task or date", "@"],
  ["Undo", "⌘Z"],
  ["Redo", "⇧⌘Z"],
  ["Bold", "⌘B"],
  ["Italic", "⌘I"],
  ["Underline", "⌘U"],
  ["Strikethrough", "⇧⌘X"],
  ["Superscript, subscript", "⌘.  ⌘,"],
  ["Inline code", "⌘E"],
  ["Link", "⌘K"],
  ["Open the link at the cursor", "⌥↩"],
  ["Normal text", "⌥⌘0"],
  ["Headings 1 to 6", "⌥⌘1 – 6"],
  ["Collapse or expand a section", "⌥⌘↩"],
  ["Numbered list", "⇧⌘7"],
  ["Bulleted list", "⇧⌘8"],
  ["Checklist", "⇧⌘9"],
  ["Tick a checklist item", "⌘↩"],
  ["Quote", "⇧⌘B"],
  ["Code block", "⌥⌘C"],
  ["New line in the same block", "⇧↩"],
  ["Indent, outdent", "Tab  ⇧Tab"],
  ["Move a block up or down", "⌥⇧↑  ⌥⇧↓"],
  ["Repeat the last table action", "⌘Y"],
  ["Formatting toolbar", "F6"],
  ["Comment on the selection", "⌥⌘M"],
  ["Show all comments", "⌥C"],
  ["Hide or show comments", "⌥⇧C"],
  ["This list", "⌘/"],
];

export function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <dl className="max-h-96 overflow-y-auto text-sm">
          {SHORTCUTS.map(([label, keys]) => (
            <div key={label} className="flex items-center justify-between gap-4 py-1.5">
              <dt>{label}</dt>
              <dd className="shrink-0 text-muted-foreground">{keys.split("  ").map(formatShortcut).join(", ")}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
