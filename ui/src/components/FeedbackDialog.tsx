import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Bold, Code, Italic, List, Paperclip, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Kbd } from "@/components/Kbd";
import { MarkdownBody } from "@/components/MarkdownBody";
import { feedbackApi, type FeedbackAttachmentInput } from "@/api/feedback";
import { useOptionalToastActions } from "@/context/ToastContext";
import { modKeyLabel } from "@/lib/nav-shortcuts";
import { cn } from "@/lib/utils";

/**
 * Send feedback: a markdown note (Write and Preview), attachments and pasted
 * screenshots, sent with ⌘↵. The server files it as an issue in Linear with the
 * page it was sent from. Open it from anywhere with openFeedbackDialog() or ⌘⇧F.
 */

const OPEN_EVENT = "paperclip:open-feedback";
const MAX_FILES = 8;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;

export function openFeedbackDialog() {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT));
}

export function isFeedbackShortcut(e: KeyboardEvent) {
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "f";
}

type Attachment = { id: string; file: File; previewUrl: string | null };

const TOOLS = [
  { label: "Bold", hint: "⌘B", icon: Bold, before: "**", after: "**" },
  { label: "Italic", hint: "⌘I", icon: Italic, before: "_", after: "_" },
  { label: "Code", hint: "", icon: Code, before: "`", after: "`" },
  { label: "List", hint: "", icon: List, before: "- ", after: "" },
] as const;

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}

export function FeedbackDialogHost() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    const onKey = (e: KeyboardEvent) => {
      if (!isFeedbackShortcut(e)) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN_EVENT, onOpen);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      {open ? <FeedbackDialogContent onClose={() => setOpen(false)} /> : null}
    </DialogPrimitive.Root>
  );
}

export function FeedbackDialogContent({ onClose }: { onClose: () => void }) {
  const toasts = useOptionalToastActions();
  const [preview, setPreview] = useState(false);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const filesRef = useRef(files);
  filesRef.current = files;

  useEffect(() => () => {
    for (const f of filesRef.current) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
  }, []);

  const addFiles = useCallback((list: FileList | File[] | null | undefined) => {
    const incoming = Array.from(list ?? []);
    if (!incoming.length) return;
    setFiles((current) => {
      const next = [...current];
      let total = next.reduce((n, f) => n + f.file.size, 0);
      for (const file of incoming) {
        if (next.length >= MAX_FILES) { setError(`Up to ${MAX_FILES} files`); break; }
        if (file.size > MAX_FILE_BYTES || total + file.size > MAX_TOTAL_BYTES) {
          setError(`${file.name || "That file"} is too big. Keep files under 4 MB.`);
          continue;
        }
        total += file.size;
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          file,
          previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
        });
      }
      return next;
    });
  }, []);

  const removeFile = (id: string) => {
    setFiles((current) => {
      const gone = current.find((f) => f.id === id);
      if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
      return current.filter((f) => f.id !== id);
    });
  };

  const wrap = (before: string, after: string) => {
    const el = textareaRef.current;
    setPreview(false);
    if (!el) { setText((t) => `${t}${before}text${after}`); return; }
    const { selectionStart: s, selectionEnd: e, value } = el;
    const selected = value.slice(s, e) || "text";
    const next = value.slice(0, s) + before + selected + after + value.slice(e);
    setText(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(s + before.length, s + before.length + selected.length);
    });
  };

  const send = async () => {
    if (!text.trim()) {
      setError("Say what happened first");
      setPreview(false);
      textareaRef.current?.focus();
      return;
    }
    // Optimistic: close at once and file in the background, so the wait for
    // Linear (screenshots can take ~10s) never blocks Sebastian.
    const draft = {
      body: text.trim(),
      pageUrl: window.location.href,
      pageTitle: document.title,
      userAgent: navigator.userAgent,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      files: files.map((f) => f.file),
    };
    onClose();
    void fileInBackground(draft);
  };

  const fileInBackground = async (draft: {
    body: string; pageUrl: string; pageTitle: string; userAgent: string; viewport: string; files: File[];
  }): Promise<void> => {
    const pendingId = toasts?.pushToast({
      title: draft.files.length ? "Sending feedback with your image…" : "Sending feedback…",
      tone: "info",
      ttlMs: 120_000,
    }) ?? null;
    try {
      const attachments: FeedbackAttachmentInput[] = await Promise.all(draft.files.map(async (file, i) => ({
        name: file.name || `pasted-${i + 1}.png`,
        contentType: file.type || "application/octet-stream",
        dataBase64: await readAsBase64(file),
      })));
      const result = await feedbackApi.send({
        body: draft.body,
        pageUrl: draft.pageUrl,
        pageTitle: draft.pageTitle,
        userAgent: draft.userAgent,
        viewport: draft.viewport,
        attachments,
      });
      if (pendingId) toasts?.dismissToast(pendingId);
      if (result.status === "filed") {
        toasts?.pushToast({
          title: `Filed in Linear as ${result.identifier}`,
          tone: "success",
          action: { label: "Open", onClick: () => window.open(result.url, "_blank", "noopener,noreferrer") },
        });
      } else {
        toasts?.pushToast({ title: "Saved, not in Linear yet", body: result.message, tone: "warn" });
      }
    } catch (err) {
      if (pendingId) toasts?.dismissToast(pendingId);
      toasts?.pushToast({
        title: "Couldn’t send your feedback",
        body: err instanceof Error ? err.message : "Unknown error. Your note is kept; try again.",
        tone: "error",
        ttlMs: 60_000,
        action: { label: "Retry", onClick: () => void fileInBackground(draft) },
      });
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void send(); return; }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "b") { e.preventDefault(); wrap("**", "**"); return; }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "i") { e.preventDefault(); wrap("_", "_"); }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
    if (images.length) { e.preventDefault(); addFiles(images); }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    addFiles(e.dataTransfer.files);
  };

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
      <DialogPrimitive.Content
        aria-describedby={undefined}
        onKeyDown={onKeyDown}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
        onDrop={onDrop}
        className={cn(
          "fixed left-1/2 top-1/2 z-50 flex w-(--sz-calc-25) max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-(--rf-overlay-shadow) outline-none",
          "data-[state=open]:animate-in data-[state=open]:fade-in-0",
          dragging && "ring-2 ring-ring",
        )}
      >
        <div className="flex items-center justify-between px-4 pt-3.5 pb-2">
          <DialogPrimitive.Title className="text-sm font-semibold text-foreground">Send feedback</DialogPrimitive.Title>
          <DialogPrimitive.Close
            aria-label="Close"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" />
          </DialogPrimitive.Close>
        </div>

        <div className="mx-4 overflow-hidden rounded-lg border border-border bg-background">
          <div className="flex items-center gap-0.5 border-b border-border px-1.5 py-1">
            {TOOLS.map(({ label, hint, icon: Icon, before, after }) => (
              <button
                key={label}
                type="button"
                title={hint ? `${label} ${hint}` : label}
                aria-label={label}
                onClick={() => wrap(before, after)}
                className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Icon className="size-3.5" />
              </button>
            ))}
            <div className="ml-auto flex items-center rounded-md bg-muted p-0.5 text-xs font-medium" role="tablist">
              {([false, true] as const).map((isPreview) => (
                <button
                  key={String(isPreview)}
                  type="button"
                  role="tab"
                  aria-selected={preview === isPreview}
                  onClick={() => setPreview(isPreview)}
                  className={cn(
                    "rounded px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    preview === isPreview ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {isPreview ? "Preview" : "Write"}
                </button>
              ))}
            </div>
          </div>
          {preview ? (
            <div className="h-44 overflow-y-auto px-3 py-2.5 text-sm leading-relaxed text-foreground">
              {text.trim() ? <MarkdownBody softBreaks>{text}</MarkdownBody> : <p className="text-muted-foreground">Nothing to preview</p>}
            </div>
          ) : (
            <textarea
              ref={textareaRef}
              autoFocus
              value={text}
              onChange={(e) => { setText(e.target.value); if (error) setError(null); }}
              onPaste={onPaste}
              placeholder="What happened, and what did you expect? Markdown works, and you can paste a screenshot."
              className="block h-44 w-full resize-none bg-transparent px-3 py-2.5 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
            />
          )}
        </div>

        {files.length ? (
          <div className="mx-4 mt-2 flex flex-wrap gap-1.5">
            {files.map((f) => (
              <div key={f.id} className="flex max-w-(--sz-220px) items-center gap-1.5 rounded-md border border-border bg-background py-1 pl-1 pr-1.5 text-xs">
                {f.previewUrl ? (
                  <img src={f.previewUrl} alt="" className="size-6 shrink-0 rounded object-cover" />
                ) : (
                  <Paperclip className="ml-1 size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate text-foreground">{f.file.name || "Pasted image"}</span>
                <button
                  type="button"
                  aria-label={`Remove ${f.file.name || "pasted image"}`}
                  onClick={() => removeFile(f.id)}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex items-center gap-2 px-4 py-3">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,.pdf,.txt,.md,.log,.json,.csv"
            className="hidden"
            onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Paperclip className="size-3.5" />
            Attach
          </button>
          <span className="hidden text-xs text-muted-foreground sm:inline">or paste or drop images</span>
          <div className="ml-auto flex items-center gap-3">
            {error ? <span className="text-xs text-destructive" role="alert">{error}</span> : null}
            <button
              type="button"
              onClick={() => void send()}
              className="flex h-8 items-center gap-2 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
            >
              Send
              <Kbd reveal keys={[modKeyLabel(), "↵"]} className="ml-0 [&_kbd]:border-current [&_kbd]:text-current" />
            </button>
          </div>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
