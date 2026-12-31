import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Baseline,
  Bold,
  Check,
  Code,
  Highlighter,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link2,
  List,
  ListChecks,
  ListCollapse,
  ListOrdered,
  MessageSquarePlus,
  MoveVertical,
  RemoveFormatting,
  SmilePlus,
  Sparkles,
  Strikethrough,
  Subscript,
  Superscript,
  Underline,
} from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { HIGHLIGHT_COLORS, LINE_SPACINGS, TEXT_COLORS } from "../schema/format-options";
import { EMOJI, QUICK_REACTIONS, searchEmoji } from "./emoji";
import { FloatingMenu } from "./FloatingMenu";
import { formatShortcut } from "./shortcut-label";
import { ToolbarButton, ToolbarDivider, ToolbarMenu } from "./toolbar-parts";
import { hasFormattableSelection, readToolbarState, sameToolbarState, selectionRect } from "./toolbar-state";

export interface SelectionToolbarActions {
  onComment?: () => void;
  onAsk?: () => void;
  onReact?: (emoji: string) => void;
  onLink: () => void;
  askLabel?: string;
}

const STYLES = [
  { label: "Body", level: 0, shortcut: "⌥⌘0", className: "" },
  { label: "Heading 1", level: 1, shortcut: "⌥⌘1", className: "text-xl font-semibold" },
  { label: "Heading 2", level: 2, shortcut: "⌥⌘2", className: "text-lg font-semibold" },
  { label: "Heading 3", level: 3, shortcut: "⌥⌘3", className: "font-semibold" },
] as const;

function Swatches({
  colors,
  selected,
  kind,
  onSelect,
}: {
  colors: readonly string[];
  selected: string | null;
  kind: "text" | "highlight";
  onSelect: (color: string | null) => void;
}) {
  return (
    <div className="grid grid-cols-5 gap-1 p-1">
      {[null, ...colors].map((color) => {
        const name = color ?? (kind === "text" ? "Default" : "None");
        return (
          <DropdownMenuItem
            key={name}
            aria-label={name}
            title={name}
            data-color={color ?? undefined}
            className={cn(
              "document-color-swatch size-8 justify-center p-0",
              kind === "highlight" && "is-highlight",
              selected === color && "ring-2 ring-ring",
            )}
            onSelect={() => onSelect(color)}
          >
            {color || kind === "text" ? "A" : "–"}
          </DropdownMenuItem>
        );
      })}
    </div>
  );
}

export function EmojiPicker({ onSelect }: { onSelect: (emoji: string) => void }) {
  const [query, setQuery] = useState("");
  return (
    <div className="space-y-1 p-1">
      <input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => event.stopPropagation()}
        placeholder="Search emoji"
        aria-label="Search emoji"
        className="h-8 w-full rounded-md border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <div className="grid max-h-48 grid-cols-8 overflow-y-auto">
        {(query ? searchEmoji(query) : EMOJI).map(({ emoji, name }) => (
          <button
            key={emoji}
            type="button"
            aria-label={name}
            title={name}
            className="flex size-8 items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onSelect(emoji)}
          >
            {emoji}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ListItems({ editor, active }: { editor: Editor; active: string | null }) {
  const chain = () => editor.chain().focus();
  const items = [
    ["bulletList", "Bulleted list", "⇧⌘8", List, () => chain().toggleBulletList().run()],
    ["orderedList", "Numbered list", "⇧⌘7", ListOrdered, () => chain().toggleOrderedList().run()],
    ["taskList", "Checklist", "⇧⌘9", ListChecks, () => chain().toggleTaskList().run()],
    ["toggle", "Toggle list", "", ListCollapse, () => chain().insertToggle().run()],
  ] as const;
  return items.map(([name, label, shortcut, Icon, run]) => (
    <DropdownMenuItem key={name} onSelect={run} className={cn(active === name && "bg-selected")}>
      <Icon className="size-4" aria-hidden />
      {label}
      {shortcut ? <DropdownMenuShortcut>{formatShortcut(shortcut)}</DropdownMenuShortcut> : null}
    </DropdownMenuItem>
  ));
}

export function SelectionToolbar({
  editor,
  isEditable,
  actions,
  focusRequest,
}: {
  editor: Editor;
  isEditable: boolean;
  actions: SelectionToolbarActions;
  focusRequest: number;
}) {
  const [isSelecting, setIsSelecting] = useState(false);
  const [openMenus, setOpenMenus] = useState(0);
  const [isReacting, setIsReacting] = useState(false);
  const [showsAllEmoji, setShowsAllEmoji] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const handledFocusRequest = useRef(focusRequest);
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => readToolbarState(current),
    equalityFn: sameToolbarState,
  });
  const { hasSelection, isFocused, range } = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      hasSelection: hasFormattableSelection(current),
      isFocused: current.isFocused,
      range: `${current.state.selection.from}-${current.state.selection.to}`,
    }),
  });

  useEffect(() => {
    const { dom } = editor.view;
    const start = () => setIsSelecting(true);
    const stop = () => setIsSelecting(false);
    dom.addEventListener("pointerdown", start);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      dom.removeEventListener("pointerdown", start);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [editor]);

  useEffect(() => {
    setIsReacting(false);
    setShowsAllEmoji(false);
  }, [range]);

  const hasFocusWithin = () => Boolean(ref.current?.contains(document.activeElement));
  const isVisible = hasSelection && !isSelecting && (isFocused || openMenus > 0 || hasFocusWithin());

  useEffect(() => {
    if (!isVisible || handledFocusRequest.current === focusRequest) return;
    handledFocusRequest.current = focusRequest;
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [focusRequest, isVisible]);

  if (!isVisible) return null;
  const chain = () => editor.chain().focus();
  const returnFocus = () => editor.commands.focus();
  const menuProps = {
    onOpenChange: (open: boolean) => setOpenMenus((count) => Math.max(0, count + (open ? 1 : -1))),
    onReturnFocus: returnFocus,
  };
  const reviewButtons = (
    <>
      {actions.onReact ? (
        <ToolbarButton label="Add reaction" onClick={() => setIsReacting(true)}><SmilePlus aria-hidden /></ToolbarButton>
      ) : null}
      {actions.onComment ? (
        <ToolbarButton label="Comment" shortcut="⌥⌘M" onClick={actions.onComment}><MessageSquarePlus aria-hidden /></ToolbarButton>
      ) : null}
      {actions.onAsk ? (
        <ToolbarButton label={actions.askLabel ?? "Ask an agent"} onClick={actions.onAsk}><Sparkles aria-hidden /></ToolbarButton>
      ) : null}
    </>
  );
  if (!isEditable && !actions.onComment && !actions.onReact) return null;

  return (
    <FloatingMenu
      anchor={() => selectionRect(editor)}
      placement="top"
      role="toolbar"
      aria-label="Formatting"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          if (isReacting) setIsReacting(false);
          else returnFocus();
          return;
        }
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (index === -1) return;
        event.preventDefault();
        buttons[(index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length]!.focus();
      }}
    >
      <div ref={ref} className="flex flex-wrap items-center gap-0.5 p-1" data-testid="document-selection-toolbar">
        {isReacting && actions.onReact ? (
          <div className="flex flex-col">
            <div className="flex items-center gap-0.5">
              {QUICK_REACTIONS.map(({ emoji, name }) => (
                <ToolbarButton key={emoji} label={name} onClick={() => actions.onReact?.(emoji)}><span aria-hidden>{emoji}</span></ToolbarButton>
              ))}
              <ToolbarButton label="More emoji" isActive={showsAllEmoji} onClick={() => setShowsAllEmoji((shown) => !shown)}>
                <SmilePlus aria-hidden />
              </ToolbarButton>
            </div>
            {showsAllEmoji ? <EmojiPicker onSelect={(emoji) => actions.onReact?.(emoji)} /> : null}
          </div>
        ) : !isEditable ? reviewButtons : (
          <>
            <ToolbarMenu label={`Text style: ${state.style}`} trigger={<span className="px-0.5">{state.style}</span>} contentClassName="w-60" {...menuProps}>
              {STYLES.map(({ label, level, shortcut, className }) => (
                <DropdownMenuItem
                  key={label}
                  onSelect={() => (level === 0 ? chain().setParagraph().run() : chain().setHeading({ level }).run())}
                >
                  <span className={className}>{label}</span>
                  <DropdownMenuShortcut>{formatShortcut(shortcut)}</DropdownMenuShortcut>
                  {state.style === label ? <Check className="size-4" aria-hidden /> : null}
                </DropdownMenuItem>
              ))}
            </ToolbarMenu>
            <ToolbarDivider />
            <ToolbarButton label="Bold" shortcut="⌘B" isActive={state.isBold} onClick={() => chain().toggleBold().run()}><Bold aria-hidden /></ToolbarButton>
            <ToolbarButton label="Italic" shortcut="⌘I" isActive={state.isItalic} onClick={() => chain().toggleItalic().run()}><Italic aria-hidden /></ToolbarButton>
            <ToolbarMenu
              label="Underline and more"
              isActive={state.isUnderline || state.isStrike || state.isSuperscript || state.isSubscript}
              trigger={<Underline aria-hidden />}
              contentClassName="w-56"
              {...menuProps}
            >
              {([
                ["Underline", "⌘U", Underline, state.isUnderline, () => chain().toggleUnderline().run()],
                ["Strikethrough", "⇧⌘X", Strikethrough, state.isStrike, () => chain().toggleStrike().run()],
                ["Superscript", "⌘.", Superscript, state.isSuperscript, () => chain().unsetSubscript().toggleSuperscript().run()],
                ["Subscript", "⌘,", Subscript, state.isSubscript, () => chain().unsetSuperscript().toggleSubscript().run()],
              ] as const).map(([label, shortcut, Icon, isActive, run]) => (
                <DropdownMenuItem key={label} onSelect={run} className={cn(isActive && "bg-selected")}>
                  <Icon className="size-4" aria-hidden />
                  {label}
                  <DropdownMenuShortcut>{formatShortcut(shortcut)}</DropdownMenuShortcut>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => chain().unsetAllMarks().run()}>
                <RemoveFormatting className="size-4" aria-hidden />
                Clear formatting
              </DropdownMenuItem>
            </ToolbarMenu>
            <ToolbarButton label="Inline code" shortcut="⌘E" isActive={state.isCode} onClick={() => chain().toggleCode().run()}><Code aria-hidden /></ToolbarButton>
            <ToolbarMenu label="Text color" isActive={state.textColor !== null} trigger={<Baseline aria-hidden />} contentClassName="w-auto" {...menuProps}>
              <DropdownMenuLabel>Text color</DropdownMenuLabel>
              <Swatches colors={TEXT_COLORS} kind="text" selected={state.textColor} onSelect={(color) => chain().setTextColor(color).run()} />
            </ToolbarMenu>
            <ToolbarMenu label="Highlight" isActive={state.highlight !== null} trigger={<Highlighter aria-hidden />} contentClassName="w-auto" {...menuProps}>
              <DropdownMenuLabel>Highlight</DropdownMenuLabel>
              <Swatches colors={HIGHLIGHT_COLORS} kind="highlight" selected={state.highlight} onSelect={(color) => chain().setHighlight(color).run()} />
            </ToolbarMenu>
            <ToolbarDivider />
            <ToolbarMenu label="Lists" isActive={state.list !== null} trigger={<List aria-hidden />} contentClassName="w-56" {...menuProps}>
              <ListItems editor={editor} active={state.list} />
            </ToolbarMenu>
            <ToolbarMenu label="Line spacing" trigger={<MoveVertical aria-hidden />} contentClassName="w-60" {...menuProps}>
              {LINE_SPACINGS.map(({ value, label }) => (
                <DropdownMenuItem key={value} onSelect={() => chain().setLineSpacing(value).run()}>
                  {label}
                  {state.lineSpacing === value ? <Check className="ml-auto size-4" aria-hidden /> : null}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => chain().toggleParagraphSpace("spaceBefore").run()}>
                {state.spaceBefore ? "Remove space before paragraph" : "Add space before paragraph"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => chain().toggleParagraphSpace("spaceAfter").run()}>
                {state.spaceAfter ? "Remove space after paragraph" : "Add space after paragraph"}
              </DropdownMenuItem>
            </ToolbarMenu>
            <ToolbarMenu
              label="Alignment and indent"
              trigger={state.align === "center" ? <AlignCenter aria-hidden /> : state.align === "right" ? <AlignRight aria-hidden /> : <AlignLeft aria-hidden />}
              contentClassName="w-52"
              {...menuProps}
            >
              {([
                ["left", "Align left", AlignLeft],
                ["center", "Align center", AlignCenter],
                ["right", "Align right", AlignRight],
                ["justify", "Justify", AlignJustify],
              ] as const).map(([value, label, Icon]) => (
                <DropdownMenuItem key={value} onSelect={() => chain().setAlignment(value).run()}>
                  <Icon className="size-4" aria-hidden />
                  {label}
                  {state.align === value ? <Check className="ml-auto size-4" aria-hidden /> : null}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => chain().changeIndent(1).run()}>
                <IndentIncrease className="size-4" aria-hidden />
                Increase indent
                <DropdownMenuShortcut>{formatShortcut("⌘]")}</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => chain().changeIndent(-1).run()}>
                <IndentDecrease className="size-4" aria-hidden />
                Decrease indent
                <DropdownMenuShortcut>{formatShortcut("⌘[")}</DropdownMenuShortcut>
              </DropdownMenuItem>
            </ToolbarMenu>
            <ToolbarButton label="Link" shortcut="⌘K" isActive={state.isLink} onClick={actions.onLink}><Link2 aria-hidden /></ToolbarButton>
            {actions.onReact || actions.onComment || actions.onAsk ? <ToolbarDivider /> : null}
            {reviewButtons}
          </>
        )}
      </div>
    </FloatingMenu>
  );
}
