import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { Boxes, Calendar, CalendarClock } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MentionAvatar, issueMentionTitle } from "@/components/EditorMentionChips";
import type { MentionOption } from "@/components/MarkdownEditor";
import { StatusIcon } from "@/components/StatusIcon";
import { useEditorAutocomplete } from "@/context/EditorAutocompleteContext";
import { filterMentionOptions, useTaskMentionSearch } from "@/hooks/useTaskMentionSearch";
import { cn } from "@/lib/utils";
import { triggerMenuKey, type TriggerMatch, type TriggerMenuHandlers } from "../extensions/trigger-menu";
import { formatChipDate } from "../schema/inline-nodes";
import { filterBlockCommands } from "./block-commands";
import { searchEmoji } from "./emoji";
import { FloatingMenu } from "./FloatingMenu";
import { mentionAttributes } from "./mention-content";
import { toDateValue } from "./MonthCalendar";
import { formatShortcut } from "./shortcut-label";

interface MenuItem {
  id: string;
  group: string;
  title: string;
  detail?: string;
  shortcut?: string;
  icon: React.ReactNode;
  run: () => void;
}

const MAX_MENTIONS = 12;

function mentionIcon(option: MentionOption) {
  if (option.kind === "user") return <MentionAvatar name={option.name} image={option.userImage} />;
  if (option.kind === "issue" && option.issueStatus) return <StatusIcon {...option.issueStatus} />;
  if (option.kind === "project") return <Boxes className="size-4" aria-hidden />;
  return (
    <AgentAvatar
      agent={{ id: option.agentId ?? option.id, appearance: option.agentAppearance }}
      size={16}
    />
  );
}

const MENTION_GROUPS: Record<string, string> = { user: "People", project: "Projects", issue: "Tasks", agent: "Agents" };

function dateItems(query: string): { label: string; date: string }[] {
  const offsets: [string, number][] = [["Today", 0], ["Tomorrow", 1], ["Yesterday", -1]];
  return offsets
    .filter(([label]) => !query || label.toLowerCase().startsWith(query))
    .map(([label, offset]) => {
      const date = new Date();
      date.setDate(date.getDate() + offset);
      return { label, date: toDateValue(date) };
    });
}

export function TriggerMenuPanel({
  editor,
  handlersRef,
  mentions,
  companyId,
  currentIssueId,
  pickFile,
}: {
  editor: Editor;
  handlersRef: RefObject<TriggerMenuHandlers>;
  mentions: MentionOption[] | undefined;
  companyId: string | null | undefined;
  currentIssueId: string | null | undefined;
  pickFile: (accept: string) => void;
}) {
  const match = useEditorState<TriggerMatch | null>({
    editor,
    selector: ({ editor: current }) => (current ? triggerMenuKey.getState(current.state)?.match ?? null : null),
    equalityFn: (left, right) =>
      left === right || (left?.from === right?.from && left?.to === right?.to && left?.query === right?.query),
  });
  const { slashCommands, requestSlashCommands } = useEditorAutocomplete();
  const query = match?.query.trim().toLowerCase() ?? "";
  const isMention = match?.character === "@";
  const search = useTaskMentionSearch(isMention ? companyId : null, query);
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const isSlash = match?.character === "/";

  useEffect(() => {
    if (isSlash) requestSlashCommands();
  }, [isSlash, requestSlashCommands]);

  const items = useMemo<MenuItem[]>(() => {
    if (!match) return [];
    const replace = () => editor.chain().focus().deleteRange({ from: match.from, to: match.to });
    if (match.character === ":") {
      return searchEmoji(match.query).slice(0, 8).map(({ emoji, name }) => ({
        id: emoji,
        group: "Emoji",
        title: name,
        icon: <span aria-hidden>{emoji}</span>,
        run: () => replace().insertContent(emoji).run(),
      }));
    }
    if (match.character === "/") {
      const blocks: MenuItem[] = filterBlockCommands(match.query).map((command) => ({
        id: command.id,
        group: command.group,
        title: command.title,
        shortcut: command.shortcut,
        icon: <command.icon className="size-4" aria-hidden />,
        run: () => {
          replace().run();
          command.run(editor, { pickFile });
        },
      }));
      const commands = !query ? [] : slashCommands
        .filter((command) => command.kind !== "action" && command.name.toLowerCase().includes(query))
        .slice(0, 6)
        .map((command) => ({
          id: command.id,
          group: "Skills and routines",
          title: command.name,
          icon: command.kind === "routine" ? <CalendarClock className="size-4" aria-hidden /> : <Boxes className="size-4" aria-hidden />,
          run: () => {
            if (command.kind === "action") return;
            const label = command.kind === "skill" ? `/${command.slug}` : command.name;
            replace()
              .insertContent([{ type: "mentionChip", attrs: { href: command.href, label } }, { type: "text", text: " " }])
              .run();
          },
        }));
      return [...blocks, ...commands];
    }
    const dates = dateItems(query).map(({ label, date }) => ({
      id: `date-${label}`,
      group: "Dates",
      title: label,
      detail: formatChipDate(date),
      icon: <Calendar className="size-4" aria-hidden />,
      run: () =>
        replace()
          .insertContent([{ type: "dateChip", attrs: { date, label: formatChipDate(date) } }, { type: "text", text: " " }])
          .run(),
    }));
    const people = filterMentionOptions(mentions, search, query, currentIssueId, MAX_MENTIONS).map((option) => ({
      id: option.id,
      group: MENTION_GROUPS[option.kind ?? "agent"] ?? "Agents",
      title: option.kind === "issue" ? issueMentionTitle(option) || option.name : option.name,
      detail: option.issueIdentifier,
      icon: mentionIcon(option),
      run: () => {
        const attrs = mentionAttributes(option);
        if (attrs) replace().insertContent([{ type: "mentionChip", attrs }, { type: "text", text: " " }]).run();
      },
    }));
    const order = ["Agents", "People", "Projects", "Tasks", "Dates"];
    return [...people, ...dates].sort((left, right) => order.indexOf(left.group) - order.indexOf(right.group));
  }, [currentIssueId, editor, match, mentions, pickFile, query, search, slashCommands]);

  useEffect(() => setActiveIndex(0), [match?.from, match?.query]);

  useEffect(() => {
    listRef.current?.querySelector("[aria-selected='true']")?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  handlersRef.current = {
    onKeyDown: (event) => {
      if (items.length === 0 || event.isComposing) return false;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((current) => (current + delta + items.length) % items.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        items[Math.min(activeIndex, items.length - 1)]!.run();
        return true;
      }
      return false;
    },
  };

  if (!match || (items.length === 0 && !(isMention && query))) return null;
  const label = isSlash ? "Insert" : isMention ? "Mention" : "Emoji";
  return (
    <FloatingMenu
      anchor={() => {
        const coordinates = editor.view.coordsAtPos(match.from);
        return new DOMRect(coordinates.left, coordinates.top, 0, coordinates.bottom - coordinates.top);
      }}
      className="w-72 p-1"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div ref={listRef} role="listbox" aria-label={label} className="max-h-80 overflow-y-auto">
        {items.length === 0 ? (
          <p className="px-2 py-1.5 text-sm text-muted-foreground">{search.pending ? "Searching…" : "No matches"}</p>
        ) : null}
        {items.map((item, index) => {
          const startsGroup = item.group !== items[index - 1]?.group;
          return (
            <div key={`${item.group}-${item.id}`} role="presentation">
              {startsGroup && index > 0 ? <div className="-mx-1 my-1 h-px bg-border" role="presentation" /> : null}
              {startsGroup && !isSlash ? <p className="px-2 py-1 text-xs text-muted-foreground">{item.group}</p> : null}
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                tabIndex={-1}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                  index === activeIndex && "bg-accent",
                )}
                onMouseMove={() => setActiveIndex(index)}
                onClick={item.run}
              >
                <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">{item.icon}</span>
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                {item.detail || item.shortcut ? (
                  <span className="shrink-0 text-xs text-muted-foreground">{item.detail ?? formatShortcut(item.shortcut!)}</span>
                ) : null}
              </button>
            </div>
          );
        })}
      </div>
    </FloatingMenu>
  );
}

