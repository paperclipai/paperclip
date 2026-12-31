import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { Ellipsis, ImageIcon, List, Plus, Table2, Type, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { uiStyle } from "@/lib/ui-refresh";
import { DEFAULT_PAGE_SETTINGS, PAGE_FONTS, type PageFont, type PageSettings } from "../schema/format-options";
import { countWords } from "../headings";
import { blockCommand } from "./block-commands";
import { ListItems } from "./SelectionToolbar";
import { formatShortcut } from "./shortcut-label";
import { ToolbarButton, ToolbarDivider, ToolbarMenu } from "./toolbar-parts";

const INSERT_GROUPS = [
  ["quote", "code-block", "callout", "divider", "table-of-contents"],
  ["dropdown", "date", "footnote"],
] as const;

const FONT_LABELS: Record<PageFont, string> = { sans: "Sans", serif: "Serif", mono: "Mono" };

export function BottomToolbar({
  editor,
  canUpload,
  pickFile,
  askLabel,
  onAsk,
  onOpenShortcuts,
  showPageSettings,
}: {
  editor: Editor;
  canUpload: boolean;
  pickFile: (accept: string) => void;
  askLabel?: string;
  onAsk?: () => void;
  onOpenShortcuts: () => void;
  showPageSettings: boolean;
}) {
  const { page, words, characters, list } = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const text = current.state.doc.textBetween(0, current.state.doc.content.size, " ", " ");
      return {
        page: (current.state.doc.attrs.page as PageSettings | null) ?? DEFAULT_PAGE_SETTINGS,
        words: countWords(text),
        characters: text.replace(/\s/g, "").length,
        list: ["bulletList", "orderedList", "taskList"].find((name) => current.isActive(name)) ?? null,
      };
    },
  });
  const updatePage = (change: Partial<PageSettings>) => {
    editor.view.dispatch(editor.state.tr.setDocAttribute("page", { ...page, ...change }));
  };
  const context = { pickFile };
  const menuProps = { side: "top" as const, onReturnFocus: () => editor.commands.focus() };
  return (
    <div
      role="toolbar"
      aria-label="Insert"
      data-testid="document-bottom-toolbar"
      className={cn(
        "document-bottom-toolbar flex items-center gap-0.5 bg-popover p-1 text-popover-foreground",
        uiStyle("rounded-md border shadow-md", "rounded-xl border shadow-(--shadow-menu)"),
      )}
    >
      <ToolbarButton label="Table" onClick={() => blockCommand("table").run(editor, context)}><Table2 aria-hidden /></ToolbarButton>
      {canUpload ? (
        <ToolbarMenu label="Image or video" trigger={<ImageIcon aria-hidden />} {...menuProps}>
          <DropdownMenuItem onSelect={() => pickFile("image/*")}><ImageIcon className="size-4" aria-hidden />Image…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => pickFile("video/*")}><Video className="size-4" aria-hidden />Video…</DropdownMenuItem>
        </ToolbarMenu>
      ) : null}
      <ToolbarMenu label="Lists" isActive={list !== null} trigger={<List aria-hidden />} contentClassName="w-56" {...menuProps}>
        <ListItems editor={editor} active={list} />
      </ToolbarMenu>
      <ToolbarMenu label="Insert" trigger={<Plus aria-hidden />} contentClassName="w-56" {...menuProps}>
        {INSERT_GROUPS.map((group, index) => (
          <div key={group[0]} role="group">
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {group.map((id) => {
              const command = blockCommand(id);
              return (
                <DropdownMenuItem key={id} onSelect={() => command.run(editor, context)}>
                  <command.icon className="size-4" aria-hidden />
                  {command.title}
                  {command.shortcut ? <DropdownMenuShortcut>{formatShortcut(command.shortcut)}</DropdownMenuShortcut> : null}
                </DropdownMenuItem>
              );
            })}
          </div>
        ))}
      </ToolbarMenu>
      <ToolbarMenu label="More" trigger={<Ellipsis aria-hidden />} contentClassName="w-60" {...menuProps}>
        <DropdownMenuLabel className="font-normal text-muted-foreground" data-testid="document-word-count">
          {`${words.toLocaleString()} ${words === 1 ? "word" : "words"} · ${characters.toLocaleString()} characters`}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {showPageSettings ? (
          <>
            {([["Heading font", "headingFont"], ["Body font", "bodyFont"]] as const).map(([label, field]) => (
              <DropdownMenuSub key={field}>
                <DropdownMenuSubTrigger>
                  <Type className="size-4" aria-hidden />
                  {label}
                  <span className="ml-auto text-xs text-muted-foreground">{FONT_LABELS[page[field]]}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup value={page[field]} onValueChange={(font) => updatePage({ [field]: font as PageFont })}>
                    {PAGE_FONTS.map((font) => (
                      <DropdownMenuRadioItem key={font} value={font}>{FONT_LABELS[font]}</DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ))}
            <DropdownMenuCheckboxItem checked={page.wide} onCheckedChange={(wide) => updatePage({ wide: wide === true })}>
              Full width
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem onSelect={onOpenShortcuts}>
          Keyboard shortcuts
          <DropdownMenuShortcut>{formatShortcut("⌘/")}</DropdownMenuShortcut>
        </DropdownMenuItem>
      </ToolbarMenu>
      {onAsk ? (
        <>
          <ToolbarDivider />
          <Button type="button" size="sm" variant="secondary" className="h-8 max-w-48 pointer-coarse:h-11" onMouseDown={(event) => event.preventDefault()} onClick={onAsk}>
            <span className="truncate">{askLabel}</span>
          </Button>
        </>
      ) : null}
    </div>
  );
}
