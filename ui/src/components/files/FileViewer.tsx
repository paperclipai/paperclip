import { useRecordRecentlyViewed } from "@/hooks/useRecentlyViewed";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject, type UIEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CornerDownLeft,
  Download,
  ExternalLink,
  FileQuestion,
  Link2,
  MapPin,
  MessageSquare,
  X,
} from "lucide-react";
import type { CompanyArtifact } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { DocumentMarkdownBody } from "@/components/DocumentMarkdownBody";
import { IssueDocumentAnnotations } from "@/components/IssueDocumentAnnotations";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Button } from "@/components/ui/button";
import { useToastActions } from "@/context/ToastContext";
import { useResolvedViewerId } from "@/hooks/useResolvedViewerId";
import { copyTextToClipboard } from "@/lib/clipboard";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import {
  documentKeyFromHref,
  fileNoteAnchorLabel,
  fileNotesFromComments,
  filePreviewKind,
  formatFileNote,
  parseCsv,
  type FileNote,
  type FileNoteAnchor,
  type FilePreviewKind,
} from "./file-notes";
import { FileKindIcon } from "./FilesList";

const NOTE_COMMENT_LIMIT = 200;

function filesNotesKey(issueId: string) {
  return ["files", "notes", issueId] as const;
}

const HINTS: Record<FilePreviewKind, string> = {
  document: "Select words to note them",
  markdown: "Select words to note them",
  text: "Select words to note them",
  csv: "Right-click a cell to note it",
  image: "Press Pin a spot, then click the file",
  pdf: "Press Pin a spot, then click the file",
  html: "Press Pin a spot, then click the page",
  video: "Add a note about this video",
  none: "Add a note about this file",
};

const PINNABLE: ReadonlySet<FilePreviewKind> = new Set<FilePreviewKind>(["image", "pdf", "html"]);
const SELECTABLE: ReadonlySet<FilePreviewKind> = new Set<FilePreviewKind>(["markdown", "text"]);

const TOP_BAR_BUTTON =
  "flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-(--rf-raised) hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function TopBarButton({ label, onClick, href, download, children }: {
  label: string;
  onClick?: () => void;
  href?: string;
  download?: boolean;
  children: ReactNode;
}) {
  if (href) {
    return (
      <a
        href={href}
        aria-label={label}
        title={label}
        className={TOP_BAR_BUTTON}
        target={download ? undefined : "_blank"}
        rel="noreferrer"
        download={download || undefined}
      >
        {children}
      </a>
    );
  }
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={TOP_BAR_BUTTON}>
      {children}
    </button>
  );
}

/** Finds the first text node holding the quote and selects it, so the browser shows where a note points. */
function revealQuote(container: HTMLElement | null, quote: string): boolean {
  if (!container || !quote) return false;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const text = node.textContent ?? "";
    const at = text.indexOf(quote);
    if (at >= 0) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + quote.length);
      node.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    }
    node = walker.nextNode();
  }
  // The quote crosses formatting: scroll to the smallest block that holds it.
  const blocks = Array.from(container.querySelectorAll<HTMLElement>("p, li, h1, h2, h3, h4, td, th, pre, blockquote"))
    .filter((element) => (element.textContent ?? "").includes(quote))
    .sort((a, b) => (a.textContent ?? "").length - (b.textContent ?? "").length);
  blocks[0]?.scrollIntoView({ block: "center", behavior: "smooth" });
  return blocks.length > 0;
}

type OutlineHeading = { id: number; text: string; element: HTMLElement };

function useOutline(container: HTMLElement | null, content: unknown) {
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  useEffect(() => {
    if (!container) {
      setHeadings([]);
      return;
    }
    const read = () => {
      const found = Array.from(container.querySelectorAll<HTMLElement>("h1, h2, h3"))
        .map((element, id) => ({ id, text: (element.textContent ?? "").trim(), element }))
        .filter((heading) => heading.text.length > 0);
      setHeadings(found);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [container, content]);
  return headings;
}

function Outline({ headings, active, onJump }: { headings: OutlineHeading[]; active: number; onJump: (heading: OutlineHeading) => void }) {
  if (headings.length < 2) return null;
  return (
    <nav aria-label="Outline" className="sticky top-6 mr-5 hidden h-fit w-8 shrink-0 flex-col items-end gap-2 py-1 md:flex">
      {headings.map((heading, index) => (
        <button
          key={heading.id}
          type="button"
          aria-label={heading.text}
          aria-current={index === active ? "location" : undefined}
          onClick={() => onJump(heading)}
          className="group/outline flex h-2 items-center justify-end focus-visible:outline-none"
        >
          <span className="pointer-events-none mr-3 whitespace-nowrap text-xs text-muted-foreground opacity-0 group-hover/outline:opacity-100 group-focus-visible/outline:opacity-100">
            {heading.text}
          </span>
          <span
            className={cn(
              "h-0.5 rounded-full",
              index === active ? "w-6 bg-foreground" : "w-4 bg-input group-hover/outline:bg-muted-foreground",
            )}
          />
        </button>
      ))}
    </nav>
  );
}

function NoteCard({ note, highlighted, viewerId, onShow }: { note: FileNote; highlighted: boolean; viewerId: string | null; onShow: () => void }) {
  const who = note.authorUserId && note.authorUserId === viewerId ? "You" : note.authorAgentId ? "An agent" : "A teammate";
  return (
    <li>
      <button
        type="button"
        onClick={onShow}
        disabled={!note.anchor}
        className={cn(
          "flex w-full flex-col gap-2 rounded-xl border bg-background p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          highlighted ? "border-(--rf-live)" : "border-border enabled:hover:border-input",
        )}
      >
        {note.anchor?.kind === "text" ? (
          <span className="line-clamp-3 border-l-2 border-(--rf-live) pl-2.5 text-sm text-muted-foreground">{note.anchor.quote}</span>
        ) : null}
        {note.anchor?.kind === "cell" ? (
          <span className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            <span className="shrink-0 rounded bg-(--rf-raised) px-1.5 py-0.5 font-mono text-xs text-foreground">
              Row {note.anchor.row} · {note.anchor.column}
            </span>
            <span className="truncate">{note.anchor.value}</span>
          </span>
        ) : null}
        {note.anchor?.kind === "pin" ? (
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="flex size-5 items-center justify-center rounded-full bg-(--rf-live) text-xs font-semibold tabular-nums text-background">
              {note.anchor.number}
            </span>
            Pin {note.anchor.number}
          </span>
        ) : null}
        {note.body ? <span className="text-pretty text-sm text-foreground">{note.body}</span> : null}
        <span className="text-xs text-(--rf-ink-3)">
          {who}
          {note.createdAt ? ` · ${timeAgo(note.createdAt)}` : ""}
        </span>
      </button>
    </li>
  );
}

function CommentsRail({ file, kind, notes, loading, error, anchor, onClearAnchor, highlighted, viewerId, onShow, composerRef }: {
  file: CompanyArtifact;
  kind: FilePreviewKind;
  notes: FileNote[];
  loading: boolean;
  error: boolean;
  anchor: FileNoteAnchor | null;
  onClearAnchor: () => void;
  highlighted: string | null;
  viewerId: string | null;
  onShow: (note: FileNote) => void;
  composerRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [draft, setDraft] = useState("");
  const addNote = useMutation({
    mutationFn: (body: string) => issuesApi.addComment(file.issue.id, body, false),
    onSuccess: () => {
      setDraft("");
      onClearAnchor();
      void queryClient.invalidateQueries({ queryKey: filesNotesKey(file.issue.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(file.issue.id) });
    },
    onError: () => pushToast({ title: "Couldn’t add the note", body: "Your note is still in the box. Try again.", tone: "error" }),
  });

  const send = () => {
    const text = draft.trim();
    if (!text && !anchor) {
      composerRef.current?.focus();
      return;
    }
    if (addNote.isPending) return;
    addNote.mutate(formatFileNote(file.title, anchor, text));
  };

  return (
    <aside aria-label="Comments" className="hidden w-96 shrink-0 flex-col border-l border-border lg:flex">
      <div className="flex h-14 shrink-0 items-center border-b border-border px-5">
        <h2 className="text-base font-semibold">Comments</h2>
        {notes.length > 0 ? <span className="ml-2 text-sm tabular-nums text-(--rf-ink-3)">{notes.length}</span> : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-5">
        {loading ? (
          <p className="text-sm text-muted-foreground" role="status">Loading notes…</p>
        ) : error ? (
          <p className="text-sm text-muted-foreground">Couldn’t load the notes on {file.issue.identifier}.</p>
        ) : notes.length === 0 && !anchor ? (
          <div className="m-auto flex flex-col items-center gap-2 text-(--rf-ink-3)">
            <MapPin className="size-4" aria-hidden="true" />
            <span className="text-sm text-muted-foreground">{HINTS[kind]}</span>
          </div>
        ) : (
          <ul className="flex flex-col gap-3">
            {notes.map((note) => (
              <NoteCard key={note.id} note={note} highlighted={highlighted === note.id} viewerId={viewerId} onShow={() => onShow(note)} />
            ))}
          </ul>
        )}
      </div>
      <div className="shrink-0 p-4">
        <div className="flex flex-col rounded-xl border border-input bg-background focus-within:border-muted-foreground">
          {anchor ? (
            <span className="mx-3 mt-3 flex items-start gap-2 rounded-lg bg-(--rf-raised) py-2 pl-2.5 pr-1 text-sm text-muted-foreground">
              <span className="line-clamp-2 flex-1">{fileNoteAnchorLabel(anchor)}</span>
              <button
                type="button"
                aria-label="Remove the anchor"
                onClick={onClearAnchor}
                className="flex size-6 shrink-0 items-center justify-center rounded text-(--rf-ink-3) hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          ) : null}
          <textarea
            ref={composerRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
            rows={2}
            aria-label="Add a note"
            placeholder={anchor ? "What should change here?" : "Add a note"}
            className="resize-none bg-transparent px-3.5 pt-3 text-sm text-foreground outline-none placeholder:text-(--rf-ink-3)"
          />
          <div className="flex items-center justify-between gap-2 px-3.5 pb-2">
            <span className="truncate text-xs text-(--rf-ink-3)">
              Posts on <span className="font-mono">{file.issue.identifier}</span> as a comment
            </span>
            <button
              type="button"
              aria-label="Add the note"
              onClick={send}
              disabled={addNote.isPending}
              className="flex size-8 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground hover:bg-(--rf-raised) hover:text-foreground disabled:opacity-50"
            >
              <CornerDownLeft className="size-3.5" />
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

function CsvTable({ rows, notes, anchor, highlighted, onAnchor }: {
  rows: string[][];
  notes: FileNote[];
  anchor: FileNoteAnchor | null;
  highlighted: string | null;
  onAnchor: (anchor: FileNoteAnchor) => void;
}) {
  const [header = [], ...body] = rows;
  const noteFor = (row: number, column: string) =>
    notes.find((note) => note.anchor?.kind === "cell" && note.anchor.row === row && note.anchor.column === column);
  return (
    <div className="flex flex-col gap-3">
      <span className="font-mono text-xs uppercase tracking-wider text-(--rf-ink-3)">
        {body.length} {body.length === 1 ? "row" : "rows"} · {header.length} columns
      </span>
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-(--rf-raised)">
            <tr>
              {header.map((cell, index) => (
                <th key={index} scope="col" className="px-4 py-2.5 text-left font-medium text-foreground">{cell}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, rowIndex) => (
              <tr key={rowIndex} className="border-t border-border">
                {header.map((column, columnIndex) => {
                  const value = row[columnIndex] ?? "";
                  const rowNumber = rowIndex + 1;
                  const note = noteFor(rowNumber, column);
                  const selected = anchor?.kind === "cell" && anchor.row === rowNumber && anchor.column === column;
                  return (
                    <td
                      key={columnIndex}
                      tabIndex={0}
                      data-file-note={note?.id}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        onAnchor({ kind: "cell", row: rowNumber, column, value });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                          event.preventDefault();
                          onAnchor({ kind: "cell", row: rowNumber, column, value });
                        }
                      }}
                      className={cn(
                        "relative px-4 py-2.5 text-muted-foreground outline-none focus-visible:bg-(--rf-raised)",
                        columnIndex === 0 && "font-mono text-foreground",
                        note && highlighted === note.id && "bg-(--rf-live-bg)",
                        selected && "ring-2 ring-inset ring-(--rf-live)",
                      )}
                    >
                      {value}
                      {note ? <span aria-hidden="true" className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-(--rf-live)" /> : null}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

type ShownPin = { id: string; number: number; x: number; y: number; note: FileNote | null };

function PinLayer({ pins, pending, pinMode, highlighted, onPlace, onShow, children }: {
  pins: FileNote[];
  pending: FileNoteAnchor | null;
  pinMode: boolean;
  highlighted: string | null;
  onPlace: (x: number, y: number) => void;
  onShow: (note: FileNote) => void;
  children: ReactNode;
}) {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const place = (event: MouseEvent<HTMLDivElement>) => {
    const rect = pageRef.current?.getBoundingClientRect();
    if (!rect) return;
    onPlace(((event.clientX - rect.left) / rect.width) * 100, event.clientY - rect.top);
  };
  const shown: ShownPin[] = pins.flatMap((note) =>
    note.anchor?.kind === "pin" ? [{ id: note.id, number: note.anchor.number, x: note.anchor.x, y: note.anchor.y, note }] : [],
  );
  if (pending?.kind === "pin") shown.push({ id: "pending", number: pending.number, x: pending.x, y: pending.y, note: null });
  return (
    <div ref={pageRef} className="relative">
      {children}
      {shown.map((pin) => (
        <button
          key={pin.id}
          type="button"
          data-file-note={pin.note?.id}
          aria-label={`Pin ${pin.number}`}
          onClick={() => {
            if (pin.note) onShow(pin.note);
          }}
          style={{ left: `${pin.x}%`, top: pin.y }}
          className={cn(
            "absolute z-20 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-(--rf-live) text-xs font-semibold tabular-nums text-background ring-2 ring-background",
            pin.note && highlighted === pin.note.id && "ring-4 ring-(--rf-live-bg)",
          )}
        >
          {pin.number}
        </button>
      ))}
      {pinMode ? <div onClick={place} className="absolute inset-0 z-10 cursor-crosshair bg-(--rf-live-bg) opacity-40" aria-hidden="true" /> : null}
    </div>
  );
}

function useTextContent(file: CompanyArtifact, enabled: boolean) {
  return useQuery({
    queryKey: ["files", "content", file.source, file.id, file.updatedAt],
    queryFn: async () => {
      const response = await fetch(file.contentPath!, { credentials: "include" });
      if (!response.ok) throw new Error(`Couldn’t load the file (${response.status})`);
      return response.text();
    },
    enabled: enabled && Boolean(file.contentPath),
    staleTime: 60_000,
  });
}

/**
 * A file opened in place: the file in a reading column, its outline on the right edge, and the notes rail.
 * Documents use the task's own document comments; every other file posts notes as comments on its task.
 */
export function FileViewer({ file, onClose }: { file: CompanyArtifact; onClose: () => void }) {
  const kind = filePreviewKind(file);
  const isDocument = kind === "document";
  const documentKey = isDocument ? documentKeyFromHref(file.href) : null;
  const location = useLocation();
  const { pushToast } = useToastActions();
  const { userId: viewerId } = useResolvedViewerId({ enabled: true });
  useRecordRecentlyViewed({ kind: "File", id: file.id, title: file.title, to: `/artifacts?file=${encodeURIComponent(file.id)}` });
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const [anchor, setAnchor] = useState<FileNoteAnchor | null>(null);
  const [pinMode, setPinMode] = useState(false);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [activeHeading, setActiveHeading] = useState(0);
  const [annotationsOpen, setAnnotationsOpen] = useState(true);

  const documentQuery = useQuery({
    queryKey: ["files", "document", file.issue.id, documentKey],
    queryFn: () => issuesApi.getDocument(file.issue.id, documentKey!),
    enabled: isDocument && Boolean(documentKey),
  });
  const textQuery = useTextContent(file, kind === "markdown" || kind === "csv" || kind === "text");
  const notesQuery = useQuery({
    queryKey: filesNotesKey(file.issue.id),
    queryFn: () => issuesApi.listComments(file.issue.id, { order: "asc", limit: NOTE_COMMENT_LIMIT }),
    enabled: !isDocument,
  });
  const notes = useMemo(() => fileNotesFromComments(file.title, notesQuery.data ?? []), [file.title, notesQuery.data]);
  const pins = useMemo(() => notes.filter((note) => note.anchor?.kind === "pin"), [notes]);
  const csvRows = useMemo(() => (kind === "csv" && textQuery.data ? parseCsv(textQuery.data) : []), [kind, textQuery.data]);
  const headings = useOutline(isDocument || kind === "markdown" ? content : null, documentQuery.data?.body ?? textQuery.data);

  useEffect(() => {
    backRef.current?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const focusComposer = () => window.setTimeout(() => composerRef.current?.focus(), 0);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (pinMode) {
        event.preventDefault();
        setPinMode(false);
        return;
      }
      const target = event.target;
      if (target instanceof HTMLTextAreaElement && target === composerRef.current && (target.value || anchor)) {
        event.preventDefault();
        setAnchor(null);
        target.blur();
        return;
      }
      if (target instanceof Element && target.closest("[role=menu], [role=listbox], [role=dialog]:not([data-file-viewer])")) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [anchor, onClose, pinMode]);

  const pickSelection = useCallback(() => {
    if (!SELECTABLE.has(kind)) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !content || !content.contains(selection.anchorNode)) return;
    const quote = String(selection).trim().split("\n")[0]?.trim() ?? "";
    if (quote && quote.length < 300) {
      setAnchor({ kind: "text", quote });
      focusComposer();
    }
  }, [content, kind]);

  const showNote = useCallback((note: FileNote) => {
    if (!note.anchor) return;
    setHighlighted(note.id);
    if (note.anchor.kind === "text") revealQuote(content, note.anchor.quote);
    else document.querySelector(`[data-file-note="${CSS.escape(note.id)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    window.setTimeout(() => setHighlighted((current) => (current === note.id ? null : current)), 1800);
  }, [content]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (headings.length < 2) return;
    const top = event.currentTarget.getBoundingClientRect().top + 120;
    let active = 0;
    headings.forEach((heading, index) => {
      if (heading.element.getBoundingClientRect().top <= top) active = index;
    });
    setActiveHeading(active);
  };

  const copyLink = async () => {
    await copyTextToClipboard(window.location.href);
    pushToast({ title: "Link copied", tone: "success" });
  };

  const placePin = (x: number, y: number) => {
    const next = pins.reduce((max, note) => (note.anchor?.kind === "pin" ? Math.max(max, note.anchor.number) : max), 0) + 1;
    setAnchor({ kind: "pin", number: next, x, y });
    setPinMode(false);
    focusComposer();
  };

  const loading = documentQuery.isLoading || textQuery.isLoading;
  const failed = documentQuery.isError || textQuery.isError || (isDocument && !documentKey);

  let body: ReactNode;
  if (loading) {
    body = <p className="text-sm text-muted-foreground" role="status">Loading the file…</p>;
  } else if (failed) {
    body = (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm text-muted-foreground">Couldn’t load this file.</p>
        {file.downloadPath ? (
          <Button asChild variant="outline" size="sm"><a href={file.downloadPath} download>Download it instead</a></Button>
        ) : null}
      </div>
    );
  } else if (isDocument && documentQuery.data) {
    const doc = documentQuery.data;
    body = doc.body.trim() ? (
      <IssueDocumentAnnotations
        issueId={file.issue.id}
        doc={doc}
        bodyMarkdown={doc.body}
        draftDirty={false}
        draftConflicted={false}
        historicalPreview={false}
        locationHash={location.hash}
        panelOpen={annotationsOpen}
        onPanelOpenChange={setAnnotationsOpen}
        panelPlacement="floating"
      >
        <DocumentMarkdownBody documentKey={doc.key} currentIssueId={file.issue.id} className="text-base">
          {doc.body}
        </DocumentMarkdownBody>
      </IssueDocumentAnnotations>
    ) : (
      <p className="text-sm text-muted-foreground">This document is empty.</p>
    );
  } else if (kind === "markdown") {
    body = <MarkdownBody className="text-base">{textQuery.data ?? ""}</MarkdownBody>;
  } else if (kind === "text") {
    body = <pre className="whitespace-pre-wrap break-words font-mono text-sm text-foreground">{textQuery.data ?? ""}</pre>;
  } else if (kind === "csv") {
    body = (
      <CsvTable
        rows={csvRows}
        notes={notes}
        anchor={anchor}
        highlighted={highlighted}
        onAnchor={(next) => {
          setAnchor(next);
          focusComposer();
        }}
      />
    );
  } else if (kind === "image") {
    body = (
      <PinLayer pins={pins} pending={anchor} pinMode={pinMode} highlighted={highlighted} onPlace={placePin} onShow={showNote}>
        <img src={file.contentPath!} alt={file.title} className="block max-w-full rounded-xl border border-border" />
      </PinLayer>
    );
  } else if (kind === "video") {
    body = <video src={file.contentPath!} controls className="block max-w-full rounded-xl border border-border" />;
  } else if (kind === "pdf" || kind === "html") {
    body = (
      <PinLayer pins={pins} pending={anchor} pinMode={pinMode} highlighted={highlighted} onPlace={placePin} onShow={showNote}>
        <iframe
          src={file.contentPath!}
          title={file.title}
          sandbox={kind === "html" ? "" : undefined}
          className="block h-screen w-full rounded-xl border border-border bg-background"
        />
      </PinLayer>
    );
  } else {
    body = (
      <div className="flex flex-col items-start gap-3 rounded-xl border border-border p-6">
        <FileQuestion className="size-5 text-muted-foreground" aria-hidden="true" />
        <p className="text-sm text-muted-foreground">There’s no preview for this kind of file.</p>
        {file.downloadPath ? (
          <Button asChild variant="outline" size="sm"><a href={file.downloadPath} download>Download</a></Button>
        ) : null}
      </div>
    );
  }

  const wide = isDocument || kind === "csv" || kind === "pdf" || kind === "html";

  return (
    <div role="dialog" aria-modal="true" aria-label={file.title} data-file-viewer="" className="fixed inset-0 z-40 flex flex-col bg-background text-foreground">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <button ref={backRef} type="button" aria-label="Back to Files" title="Back to Files" onClick={onClose} className={TOP_BAR_BUTTON}>
          <ArrowLeft className="size-4" />
        </button>
        <FileKindIcon file={file} className="size-4 shrink-0 text-(--rf-ink-3)" />
        <span className="truncate font-mono text-sm text-muted-foreground">{file.title}</span>
        <span className="ml-auto flex items-center gap-1">
          <TopBarButton label="Copy link" onClick={() => void copyLink()}>
            <Link2 className="size-4" />
          </TopBarButton>
          {file.openPath ? (
            <TopBarButton label="Open in a new tab" href={file.openPath}>
              <ExternalLink className="size-4" />
            </TopBarButton>
          ) : null}
          {file.downloadPath ? (
            <TopBarButton label="Download" href={file.downloadPath} download>
              <Download className="size-4" />
            </TopBarButton>
          ) : null}
          <TopBarButton label="Close" onClick={onClose}>
            <X className="size-4" />
          </TopBarButton>
        </span>
      </div>

      <div className="flex min-h-0 flex-1">
        <div onScroll={onScroll} onMouseUp={pickSelection} className="relative flex min-h-0 min-w-0 flex-1 overflow-y-auto">
          <article className={cn("mx-auto flex w-full min-w-0 flex-col gap-4 px-6 pb-24 pt-12 md:px-12", wide ? "max-w-6xl" : "max-w-3xl")}>
            <span className="text-sm text-(--rf-ink-3)">
              {file.createdByAgent?.name ?? "Added on the task"} · {timeAgo(file.updatedAt)}
            </span>
            <h1 className="text-balance text-3xl font-semibold tracking-tight">{file.title}</h1>
            <div ref={setContent} className="min-w-0">
              {body}
            </div>
          </article>
          <Outline
            headings={headings}
            active={activeHeading}
            onJump={(heading) => heading.element.scrollIntoView({ block: "start", behavior: "smooth" })}
          />
          {PINNABLE.has(kind) && !loading && !failed ? (
            <button
              type="button"
              aria-pressed={pinMode}
              onClick={() => setPinMode((value) => !value)}
              className="fixed bottom-16 left-1/2 z-30 flex h-10 -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-lg bg-(--rf-raised) px-4 text-sm text-foreground shadow-(--rf-overlay-shadow) hover:bg-(--rf-hover) aria-pressed:bg-(--rf-live) aria-pressed:text-background"
            >
              <MapPin className="size-4" aria-hidden="true" />
              {pinMode ? "Click the file · Esc cancels" : "Pin a spot"}
            </button>
          ) : null}
        </div>
        {isDocument ? null : (
          <CommentsRail
            file={file}
            kind={kind}
            notes={notes}
            loading={notesQuery.isLoading}
            error={notesQuery.isError}
            anchor={anchor}
            onClearAnchor={() => setAnchor(null)}
            highlighted={highlighted}
            viewerId={viewerId ?? null}
            onShow={showNote}
            composerRef={composerRef}
          />
        )}
      </div>

      <div className="flex h-10 shrink-0 items-center gap-3 border-t border-border px-5">
        <span className="font-mono text-xs uppercase tracking-wider text-(--rf-ink-3)">Sent in</span>
        <Link
          to={`/issues/${file.issue.identifier}`}
          className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="font-mono text-xs">{file.issue.identifier}</span>
          <span className="truncate">{file.issue.title}</span>
        </Link>
      </div>
    </div>
  );
}

/** Shown when `?file=` names a file that isn't in the loaded list. */
export function FileViewerMissing({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label="File not found" className="fixed inset-0 z-40 flex flex-col bg-background text-foreground">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <button type="button" aria-label="Back to Files" onClick={onClose} className={TOP_BAR_BUTTON}>
          <ArrowLeft className="size-4" />
        </button>
      </div>
      <div className="m-auto flex flex-col items-center gap-3 px-6 text-center">
        <FileQuestion className="size-5 text-muted-foreground" aria-hidden="true" />
        <p className="text-sm text-muted-foreground">This file isn’t in the list. It may be filtered out, or it was removed.</p>
        <Button variant="outline" size="sm" onClick={onClose}>Back to Files</Button>
      </div>
    </div>
  );
}
