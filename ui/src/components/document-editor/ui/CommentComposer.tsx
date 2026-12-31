import { useEffect, useId, useRef, useState } from "react";
import { ArrowUp, ChevronDown, Loader2, X } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
  autoFocus = false,
  onSubmit,
  onCancel,
  className,
}: {
  placeholder: string;
  submitLabel: string;
  askAgent?: AskAgentController;
  startsWithAgent?: boolean;
  autoFocus?: boolean;
  onSubmit: (draft: CommentDraft) => Promise<void>;
  onCancel?: () => void;
  className?: string;
}) {
  const [body, setBody] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<string | null>(askAgent?.defaultAgentId ?? askAgent?.agents[0]?.id ?? null);
  const [sendsToAgent, setSendsToAgent] = useState(startsWithAgent);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const checkboxId = useId();
  const agent = askAgent?.agents.find((option) => option.id === agentId) ?? askAgent?.agents[0] ?? null;

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const submit = async () => {
    const text = body.trim();
    if (!text || isSending) return;
    setIsSending(true);
    setError(null);
    try {
      await onSubmit({ body: text, agentId: sendsToAgent && agent ? agent.id : null });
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
        placeholder={sendsToAgent && agent ? `Ask ${agent.name}…` : placeholder}
        aria-label={sendsToAgent && agent ? `Ask ${agent.name}` : placeholder}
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
        {agent ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              id={checkboxId}
              checked={sendsToAgent}
              onCheckedChange={(checked) => setSendsToAgent(checked === true)}
            />
            <label htmlFor={checkboxId} className="min-w-0 truncate">{`Send to ${agent.name}`}</label>
            {askAgent!.agents.length > 1 ? (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label="Choose an agent" title="Choose an agent">
                    <ChevronDown aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto" data-document-floating="">
                  {askAgent!.agents.map((option) => (
                    <DropdownMenuItem
                      key={option.id}
                      onSelect={() => {
                        setAgentId(option.id);
                        setSendsToAgent(true);
                      }}
                    >
                      <AgentAvatar agent={option.agent} size={16} />
                      {option.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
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
