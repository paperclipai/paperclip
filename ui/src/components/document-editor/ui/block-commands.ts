import type { Editor } from "@tiptap/core";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Calendar,
  ChevronDownSquare,
  Code2,
  Heading1,
  Heading2,
  Heading3,
  ImageIcon,
  IndentIncrease,
  List,
  ListChecks,
  ListCollapse,
  ListOrdered,
  ListTree,
  MessageSquareWarning,
  Minus,
  Quote,
  StickyNote,
  Table2,
  type LucideIcon,
} from "lucide-react";
import { formatChipDate } from "../schema/inline-nodes";
import type { Alignment } from "../schema/format-options";
import { toDateValue } from "./MonthCalendar";

export interface BlockCommand {
  id: string;
  group: "basic" | "blocks" | "align" | "layout";
  title: string;
  keywords: string;
  icon: LucideIcon;
  shortcut?: string;
  run: (editor: Editor, context: { pickFile: (accept: string) => void }) => void;
}

function heading(level: 1 | 2 | 3, icon: LucideIcon): BlockCommand {
  return {
    id: `heading-${level}`,
    group: "basic",
    title: `Heading ${level}`,
    keywords: `h${level} title section`,
    icon,
    shortcut: `⌥⌘${level}`,
    run: (editor) => editor.chain().focus().setHeading({ level }).run(),
  };
}

function align(value: Alignment, title: string, icon: LucideIcon): BlockCommand {
  return {
    id: `align-${value}`,
    group: "align",
    title,
    keywords: "alignment text",
    icon,
    run: (editor) => editor.chain().focus().setAlignment(value).run(),
  };
}

export const BLOCK_COMMANDS: BlockCommand[] = [
  heading(1, Heading1),
  heading(2, Heading2),
  heading(3, Heading3),
  {
    id: "table",
    group: "basic",
    title: "Table",
    keywords: "grid rows columns",
    icon: Table2,
    run: (editor) => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: "dropdown",
    group: "basic",
    title: "Dropdown",
    keywords: "select status choice chip",
    icon: ChevronDownSquare,
    run: (editor) => editor.chain().focus().insertContent([{ type: "dropdownChip" }, { type: "text", text: " " }]).run(),
  },
  {
    id: "bulleted-list",
    group: "blocks",
    title: "Bulleted list",
    keywords: "unordered points",
    icon: List,
    shortcut: "⇧⌘8",
    run: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    id: "callout",
    group: "blocks",
    title: "Callout",
    keywords: "note tip warning important info",
    icon: MessageSquareWarning,
    run: (editor) => editor.chain().focus().setCallout("note").run(),
  },
  {
    id: "checklist",
    group: "blocks",
    title: "Checklist",
    keywords: "todo task checkbox",
    icon: ListChecks,
    shortcut: "⇧⌘9",
    run: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
  {
    id: "code-block",
    group: "blocks",
    title: "Code block",
    keywords: "snippet mermaid diagram formula latex csv",
    icon: Code2,
    shortcut: "⌥⌘C",
    run: (editor) => editor.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: "date",
    group: "blocks",
    title: "Date",
    keywords: "calendar day today",
    icon: Calendar,
    run: (editor) => {
      const date = toDateValue(new Date());
      editor
        .chain()
        .focus()
        .insertContent([{ type: "dateChip", attrs: { date, label: formatChipDate(date) } }, { type: "text", text: " " }])
        .run();
    },
  },
  {
    id: "divider",
    group: "blocks",
    title: "Divider",
    keywords: "line rule separator hr",
    icon: Minus,
    run: (editor) => editor.chain().focus().setHorizontalRule().run(),
  },
  {
    id: "footnote",
    group: "blocks",
    title: "Footnote",
    keywords: "reference note citation",
    icon: StickyNote,
    run: (editor) => editor.chain().focus().insertFootnote().run(),
  },
  {
    id: "media",
    group: "blocks",
    title: "Image or video",
    keywords: "picture photo upload media",
    icon: ImageIcon,
    run: (_editor, { pickFile }) => pickFile("image/*,video/*"),
  },
  {
    id: "numbered-list",
    group: "blocks",
    title: "Numbered list",
    keywords: "ordered steps",
    icon: ListOrdered,
    shortcut: "⇧⌘7",
    run: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    id: "quote",
    group: "blocks",
    title: "Quote",
    keywords: "blockquote citation",
    icon: Quote,
    shortcut: "⇧⌘B",
    run: (editor) => editor.chain().focus().toggleWrap("blockquote").run(),
  },
  {
    id: "table-of-contents",
    group: "blocks",
    title: "Table of contents",
    keywords: "toc outline headings",
    icon: ListTree,
    run: (editor) => editor.chain().focus().insertContent({ type: "tableOfContents" }).run(),
  },
  {
    id: "toggle-list",
    group: "blocks",
    title: "Toggle list",
    keywords: "collapse expand details",
    icon: ListCollapse,
    run: (editor) => editor.chain().focus().insertToggle().run(),
  },
  align("left", "Align left", AlignLeft),
  align("center", "Align center", AlignCenter),
  align("right", "Align right", AlignRight),
  {
    id: "increase-indent",
    group: "layout",
    title: "Increase indent",
    keywords: "tab right",
    icon: IndentIncrease,
    shortcut: "Tab",
    run: (editor) => editor.chain().focus().changeIndent(1).run(),
  },
];

export function blockCommand(id: string): BlockCommand {
  return BLOCK_COMMANDS.find((command) => command.id === id)!;
}

export function filterBlockCommands(query: string): BlockCommand[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return BLOCK_COMMANDS;
  const rank = (command: BlockCommand) => {
    const title = command.title.toLowerCase();
    if (title.startsWith(needle)) return 0;
    if (title.split(" ").some((word) => word.startsWith(needle))) return 1;
    if (command.keywords.split(" ").some((word) => word.startsWith(needle))) return 2;
    return 3;
  };
  return BLOCK_COMMANDS.map((command) => ({ command, order: rank(command) }))
    .filter(({ order }) => order < 3)
    .sort((left, right) => left.order - right.order)
    .map(({ command }) => command);
}
