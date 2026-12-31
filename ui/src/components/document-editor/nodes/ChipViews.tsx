import { useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Check, ChevronDown, Plus, X } from "lucide-react";
import { MentionAvatar } from "@/components/EditorMentionChips";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { mentionChipInlineStyle, parseMentionChipHref } from "@/lib/mention-chips";
import { useDocumentEditorEnvironment } from "../document-editor-context";
import { formatChipDate } from "../schema/inline-nodes";
import { MonthCalendar } from "../ui/MonthCalendar";

export function DateChipView({ node, updateAttributes, selected }: NodeViewProps) {
  const { isEditable } = useDocumentEditorEnvironment();
  const [open, setOpen] = useState(false);
  const label = node.attrs.label ?? formatChipDate(node.attrs.date);
  return (
    <NodeViewWrapper as="span" className="document-chip-wrapper">
      <Popover open={open} onOpenChange={(next) => setOpen(next && isEditable)}>
        <PopoverTrigger asChild>
          <button type="button" className="document-chip" data-selected={selected || undefined} aria-label={`Date: ${label}`}>
            {label}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto p-3">
          <MonthCalendar
            value={node.attrs.date}
            onSelect={(date) => {
              updateAttributes({ date, label: formatChipDate(date) });
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </NodeViewWrapper>
  );
}

export function DropdownChipView({ node, updateAttributes, selected }: NodeViewProps) {
  const { isEditable } = useDocumentEditorEnvironment();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const options = node.attrs.options as string[];
  const addOption = () => {
    const option = draft.replace(/[|<>]/g, "").trim();
    if (!option || options.includes(option)) return;
    updateAttributes({ options: [...options, option] });
    setDraft("");
  };
  return (
    <NodeViewWrapper as="span" className="document-chip-wrapper">
      <Popover open={open} onOpenChange={(next) => setOpen(next && isEditable)}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="document-chip"
            data-selected={selected || undefined}
            aria-label={`Dropdown: ${node.attrs.value}`}
          >
            {node.attrs.value}
            {isEditable ? <ChevronDown className="size-3" aria-hidden /> : null}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-56 p-1">
          <ul className="space-y-0.5" aria-label="Options">
            {options.map((option) => (
              <li key={option} className="group flex items-center rounded-md hover:bg-accent">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    updateAttributes({ value: option });
                    setOpen(false);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{option}</span>
                  {option === node.attrs.value ? <Check className="size-4" aria-hidden /> : null}
                </button>
                {options.length > 1 && option !== node.attrs.value ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove ${option}`}
                    onClick={() => updateAttributes({ options: options.filter((entry) => entry !== option) })}
                  >
                    <X aria-hidden />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          <form
            className="mt-1 flex items-center gap-1 border-t p-1 pt-2"
            onSubmit={(event) => {
              event.preventDefault();
              addOption();
            }}
          >
            <Input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Add an option"
              aria-label="Add an option"
              className="h-8"
            />
            <Button type="submit" variant="ghost" size="icon-xs" aria-label="Add option" disabled={!draft.trim()}>
              <Plus aria-hidden />
            </Button>
          </form>
        </PopoverContent>
      </Popover>
    </NodeViewWrapper>
  );
}

export function MentionChipView({ node, selected }: NodeViewProps) {
  const { mentions, openHref } = useDocumentEditorEnvironment();
  const href = String(node.attrs.href);
  const mention = parseMentionChipHref(href);
  const option = mentions.find((entry) => {
    if (mention?.kind === "agent") return entry.agentId === mention.agentId;
    if (mention?.kind === "user") return entry.userId === mention.userId;
    if (mention?.kind === "project") return entry.projectId === mention.projectId;
    return false;
  });
  const styled = mention?.kind === "agent" ? { ...mention, appearance: option?.agentAppearance ?? null } : mention;
  const label = String(node.attrs.label).replace(/^@/, "") || option?.name || href;
  return (
    <NodeViewWrapper as="span" className="document-chip-wrapper">
      <a
        href={href}
        className="document-chip document-mention"
        data-mention-kind={mention?.kind}
        data-selected={selected || undefined}
        style={styled ? mentionChipInlineStyle(styled) : undefined}
        onClick={(event) => {
          event.preventDefault();
          openHref(href);
        }}
      >
        {mention?.kind === "user" ? <MentionAvatar name={option?.name ?? label} image={option?.userImage} /> : null}
        {label}
      </a>
    </NodeViewWrapper>
  );
}
