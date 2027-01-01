import { useState, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import {
  Check,
  ChevronDown,
  Download,
  Ellipsis,
  Eye,
  FileText,
  Files,
  Keyboard,
  Link2,
  MessageSquare,
  Pencil,
  PencilLine,
  Plus,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { cn } from "@/lib/utils";
import { downloadDocument, printDocument } from "../export-document";
import type { DocumentEditorMode } from "../review/types";
import { OutlineList } from "./HeadingRail";
import { formatShortcut } from "./shortcut-label";

export interface DocumentTab {
  key: string;
  title: string;
}

export interface DocumentEditorChrome {
  title: string;
  tabs?: readonly DocumentTab[];
  activeTab?: string;
  onSelectTab?: (key: string) => void;
  onCreateTab?: (title: string) => Promise<void>;
  onModeChange: (mode: DocumentEditorMode) => void;
  canEdit: boolean;
  canSuggest: boolean;
  readersCanSuggest?: boolean;
  editDisabledReason?: string | null;
  status?: ReactNode;
  people?: ReactNode;
  onCopyLink?: () => void;
  menuItems?: ReactNode;
}

const MODES: readonly { mode: DocumentEditorMode; label: string; detail: string; icon: LucideIcon }[] = [
  { mode: "editing", label: "Editing", detail: "Change the text directly", icon: Pencil },
  { mode: "suggesting", label: "Suggesting", detail: "Your edits become suggestions", icon: PencilLine },
  { mode: "viewing", label: "Viewing", detail: "Hide suggestions and comments", icon: Eye },
];

function NewTabForm({ onCreate, onDone }: { onCreate: (title: string) => Promise<void>; onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  return (
    <form
      className="p-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!title.trim() || isCreating) return;
        setIsCreating(true);
        void onCreate(title.trim())
          .then(onDone)
          .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "The tab was not created."))
          .finally(() => setIsCreating(false));
      }}
    >
      <div className="flex items-center gap-1">
        <input
          autoFocus
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Name the new tab"
          aria-label="New tab name"
          className="h-8 min-w-0 flex-1 rounded-md border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button type="submit" variant="ghost" size="icon-xs" className="size-8" aria-label="Create tab" disabled={!title.trim() || isCreating}>
          <Check aria-hidden />
        </Button>
      </div>
      {error ? <p role="alert" className="px-1 pt-1 text-xs text-destructive">{error}</p> : null}
    </form>
  );
}

function TabsMenu({
  editor,
  chrome,
  isOutlinePinned,
  onOutlinePinnedChange,
}: {
  editor: Editor;
  chrome: DocumentEditorChrome;
  isOutlinePinned: boolean;
  onOutlinePinnedChange: (pinned: boolean) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [isNaming, setIsNaming] = useState(false);
  const tabs = chrome.tabs?.length ? chrome.tabs : [{ key: chrome.activeTab ?? "", title: chrome.title }];
  const active = tabs.find(({ key }) => key === chrome.activeTab) ?? tabs[0]!;
  return (
    <Popover
      open={isOpen}
      onOpenChange={(open) => {
        setIsOpen(open);
        if (!open) setIsNaming(false);
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="h-8 min-w-0 gap-1.5 px-2 pointer-coarse:h-11" aria-label={`Tabs and headings: ${active.title}`} data-testid="document-tabs-trigger">
          <Files className="size-4 shrink-0" aria-hidden />
          <span className="truncate font-medium">{active.title}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-1" data-document-floating="" data-testid="document-tabs-menu">
        <ul className="max-h-96 overflow-y-auto">
          {tabs.map((tab) => {
            const isActive = tab.key === active.key;
            return (
              <li key={tab.key}>
                <button
                  type="button"
                  aria-current={isActive ? "page" : undefined}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
                  onClick={() => {
                    setIsOpen(false);
                    if (!isActive) chrome.onSelectTab?.(tab.key);
                  }}
                >
                  <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                  {isActive ? <Check className="size-4 shrink-0" aria-hidden /> : null}
                </button>
                {isActive ? <OutlineList editor={editor} className="pl-6" onNavigate={() => setIsOpen(false)} /> : null}
              </li>
            );
          })}
        </ul>
        {chrome.onCreateTab ? (
          isNaming ? (
            <NewTabForm onCreate={chrome.onCreateTab} onDone={() => setIsOpen(false)} />
          ) : (
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
              onClick={() => setIsNaming(true)}
            >
              <Plus className="size-4 text-muted-foreground" aria-hidden />New tab…
            </button>
          )
        ) : null}
        <div className="mt-1 flex items-center justify-between gap-2 border-t px-2 pt-2 pb-1 text-sm">
          <span>Show headings on page</span>
          <ToggleSwitch checked={isOutlinePinned} onCheckedChange={onOutlinePinnedChange} aria-label="Show headings on page" />
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ModeMenu({ mode, chrome }: { mode: DocumentEditorMode; chrome: DocumentEditorChrome }) {
  const current = MODES.find((option) => option.mode === mode)!;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 px-2 pointer-coarse:h-11"
          aria-label={`Document mode: ${current.label}`}
          data-testid="document-mode-trigger"
          data-mode={mode}
        >
          <current.icon className="size-4" aria-hidden />
          <span className="document-top-bar-label">{current.label}</span>
          <ChevronDown className="size-3 text-muted-foreground" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64" data-document-floating="">
        <DropdownMenuRadioGroup value={mode} onValueChange={(value) => chrome.onModeChange(value as DocumentEditorMode)}>
          {MODES.filter((option) => option.mode !== "suggesting" || chrome.canSuggest).map((option) => {
            const isDisabled = option.mode !== "viewing" && !chrome.canEdit && !(option.mode === "suggesting" && chrome.readersCanSuggest);
            return (
              <DropdownMenuRadioItem
                key={option.mode}
                value={option.mode}
                disabled={isDisabled}
                trailingCheck
                className="items-start py-2"
                data-testid={`document-mode-option-${option.mode}`}
              >
                <option.icon className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium">{option.label}</span>
                  <span className="text-xs text-muted-foreground">
                    {isDisabled ? chrome.editDisabledReason ?? "Editing is not available" : option.detail}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DocumentTopBar({
  editor,
  mode,
  chrome,
  commentCount,
  isPanelOpen,
  onPanelOpenChange,
  isMarginHidden,
  onMarginHiddenChange,
  isOutlinePinned,
  onOutlinePinnedChange,
  onOpenShortcuts,
  getMarkdown,
}: {
  editor: Editor;
  mode: DocumentEditorMode;
  chrome: DocumentEditorChrome;
  commentCount: number | null;
  isPanelOpen: boolean;
  onPanelOpenChange: (open: boolean) => void;
  isMarginHidden: boolean;
  onMarginHiddenChange: (hidden: boolean) => void;
  isOutlinePinned: boolean;
  onOutlinePinnedChange: (pinned: boolean) => void;
  onOpenShortcuts: () => void;
  getMarkdown: () => string;
}) {
  const commentsLabel = commentCount ? `Comments, ${commentCount} open` : "Comments";
  return (
    <div className="document-top-bar" data-testid="document-top-bar">
      <TabsMenu editor={editor} chrome={chrome} isOutlinePinned={isOutlinePinned} onOutlinePinnedChange={onOutlinePinnedChange} />
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {chrome.people}
        {chrome.status}
        <ModeMenu mode={mode} chrome={chrome} />
        {commentCount !== null ? (
          <div className="flex items-center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn("h-8 gap-1 px-2 pointer-coarse:h-11", isPanelOpen && "bg-selected")}
              aria-label={commentsLabel}
              aria-pressed={isPanelOpen}
              title={`${commentsLabel} (${formatShortcut("⌥C")})`}
              data-testid="document-comments-toggle"
              onClick={() => onPanelOpenChange(!isPanelOpen)}
            >
              <MessageSquare className="size-4" aria-hidden />
              {commentCount > 0 ? <span className="text-xs tabular-nums">{commentCount}</span> : null}
            </Button>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-xs" className="document-comment-options h-8 w-5 pointer-coarse:size-11" aria-label="Comment options" title="Comment options">
                  <ChevronDown className="size-3 text-muted-foreground" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60" data-document-floating="">
                <DropdownMenuItem onSelect={() => onPanelOpenChange(true)}>Show all comments</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onMarginHiddenChange(!isMarginHidden)}>
                  {isMarginHidden ? "Show comments in margin" : "Hide comments in margin"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-xs" className="size-8 pointer-coarse:size-11" aria-label="Document actions" title="Document actions" data-testid="document-actions-trigger">
              <Ellipsis aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60" data-document-floating="">
            {chrome.onCopyLink ? (
              <DropdownMenuItem onSelect={chrome.onCopyLink}><Link2 className="size-4" aria-hidden />Copy link</DropdownMenuItem>
            ) : null}
            {chrome.menuItems}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger><Download className="size-4" aria-hidden />Export</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {([["markdown", "Markdown"], ["html", "Web page (HTML)"], ["text", "Plain text"]] as const).map(([format, label]) => (
                  <DropdownMenuItem key={format} onSelect={() => downloadDocument(editor, getMarkdown(), chrome.title, format)}>{label}</DropdownMenuItem>
                ))}
                <DropdownMenuItem onSelect={() => printDocument(getMarkdown(), chrome.title)}>Print or save as PDF…</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onOpenShortcuts}><Keyboard className="size-4" aria-hidden />Keyboard shortcuts</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
