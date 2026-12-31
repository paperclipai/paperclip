import { useEffect, useRef, useState } from "react";
import { ArrowUp, Loader2, X } from "lucide-react";
import { AgentRecipientPicker } from "@/components/AgentRecipientPicker";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useComposerSubmit } from "@/hooks/useComposerSubmitKey";
import { cn } from "@/lib/utils";
import type { AskAgentController } from "../review/types";

export interface CommentDraft {
  body: string;
  agentId: string | null;
}

export function CommentComposer({
  placeholder,
  submitLabel,
  askAgent,
  startsWithAgent = false,
  initialAgentId = null,
  autoFocus = false,
  onSubmit,
  onCancel,
  className,
}: {
  placeholder: string;
  submitLabel: string;
  askAgent?: AskAgentController;
  startsWithAgent?: boolean;
  initialAgentId?: string | null;
  autoFocus?: boolean;
  onSubmit: (draft: CommentDraft) => Promise<void>;
  onCancel?: () => void;
  className?: string;
}) {
  const [body, setBody] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chosenAgentId, setAgentId] = useState<string | null | undefined>(startsWithAgent ? undefined : initialAgentId);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const agents = askAgent?.agents ?? [];
  const agent = chosenAgentId === undefined
    ? agents.find(({ id }) => id === askAgent?.defaultAgentId) ?? agents[0] ?? null
    : agents.find(({ id }) => id === chosenAgentId) ?? null;

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  useEffect(() => {
    if (!isSending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isSending]);

  const submit = async () => {
    const text = body.trim();
    if (!text || isSending) return;
    setIsSending(true);
    setError(null);
    try {
      await onSubmit({ body: text, agentId: agent?.id ?? null });
      setBody("");
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "The comment was not sent. Try again.");
    } finally {
      setIsSending(false);
    }
  };
  const { onKeyDown, shortcutLabel } = useComposerSubmit(() => void submit());

  return (
    <div className={cn("space-y-2", className)} onClick={(event) => event.stopPropagation()}>
      <Textarea
        ref={inputRef}
        value={body}
        rows={2}
        placeholder={agent ? `Ask ${agent.name}…` : placeholder}
        aria-label={agent ? `Ask ${agent.name}` : placeholder}
        className="min-h-16 resize-none text-sm"
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel?.();
            return;
          }
          onKeyDown(event);
        }}
      />
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <div className="flex items-center gap-2">
        {askAgent && askAgent.agents.length > 0 ? (
          <div className="flex min-w-0 flex-1 items-center">
            <AgentRecipientPicker
              agents={askAgent.agents}
              agentId={agent?.id ?? null}
              onChange={setAgentId}
              compact
              triggerTestId="document-comment-recipient"
              className="min-w-0 pointer-coarse:h-11"
            />
          </div>
        ) : <span className="flex-1" />}
        {onCancel ? (
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Cancel" title="Cancel" onClick={onCancel}>
            <X aria-hidden />
          </Button>
        ) : null}
        <Button
          type="button"
          size="icon-xs"
          className="size-8 rounded-full pointer-coarse:size-11"
          aria-label={submitLabel}
          title={`${submitLabel} (${shortcutLabel})`}
          disabled={!body.trim() || isSending}
          onClick={() => void submit()}
        >
          {isSending ? <Loader2 className="animate-spin" aria-hidden /> : <ArrowUp aria-hidden />}
        </Button>
      </div>
    </div>
  );
}
