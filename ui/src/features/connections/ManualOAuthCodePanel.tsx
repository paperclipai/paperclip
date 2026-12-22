import { useState, type FormEvent } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import { parseManualOAuthCodeInput } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export interface ManualOAuthCodeCompletionProps {
  /** Active OAuth state bound to the current authorization attempt. */
  state: string;
  submitting: boolean;
  error: string | null;
  onClearError?: () => void;
  onSubmit: (input: string) => void;
}

export function ManualOAuthCodePanel({
  state,
  submitting,
  error,
  onClearError,
  onSubmit,
}: ManualOAuthCodeCompletionProps) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? error;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseManualOAuthCodeInput(value, state);
    if (!parsed.ok) {
      setLocalError(parsed.message);
      return;
    }
    setLocalError(null);
    onSubmit(value.trim());
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-6 border-t border-border pt-4">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight
            className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")}
            aria-hidden="true"
          />
          Have an authorization code or callback URL?
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-3">
        <form onSubmit={handleSubmit} className="space-y-3">
          <p className="text-xs text-muted-foreground">
            If sign-in finished in another browser or didn’t redirect back, paste the authorization code or full callback URL here.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="manual-oauth-code-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              aria-label="Authorization code or callback URL"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                if (localError) setLocalError(null);
                if (error) onClearError?.();
              }}
              placeholder="Paste authorization code or callback URL"
              disabled={submitting}
              className={cn("h-10 font-mono text-base md:text-sm", ANALYTICS_NO_CAPTURE_CLASS)}
            />
            <Button
              type="submit"
              variant="outline"
              disabled={submitting || !value.trim()}
              className="shrink-0"
            >
              {submitting ? (
                <>
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />
                  Completing…
                </>
              ) : (
                "Complete sign-in"
              )}
            </Button>
          </div>
          {displayedError ? (
            <p role="alert" className="text-xs text-destructive">
              {displayedError}
            </p>
          ) : null}
        </form>
      </CollapsibleContent>
    </Collapsible>
  );
}
