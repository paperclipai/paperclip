import { createContext, useContext, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * "Cancel…" on an inbox decision card: close the request for
 * everyone and send the person's note to the agent. The card's owner provides
 * the close; every action footer inside it then offers the button. Provide
 * `null` around a secondary footer (a revise panel) to leave it out.
 */
export interface DecisionCardCancel {
  /** Rejects when the close failed; the panel stays open with the note. */
  onCancel: (reason: string) => Promise<void>;
  /** Another answer to this decision is sending, here or in another view of it.
   * Cancel waits for it so the two choices can't race. */
  busy?: boolean;
}

export const DecisionCardCancelContext = createContext<DecisionCardCancel | null>(null);

/** Keeps a decision's task reference and its existing controls in one wrapping row. */
export function DecisionCardFooter({ leading, children, className }: {
  leading?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const cancel = useContext(DecisionCardCancelContext);
  // Only a footer with actions is where a person decides, so only it offers Cancel.
  if (cancel && children) {
    return <CancelableDecisionCardFooter cancel={cancel} leading={leading} className={className}>{children}</CancelableDecisionCardFooter>;
  }
  return <FooterRow leading={leading} className={className}>{children}</FooterRow>;
}

function FooterRow({ leading, children, className }: {
  leading?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div data-decision-footer className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-3", className)}>
      {leading ? <div className="min-w-0 flex-1 basis-48">{leading}</div> : null}
      {children ? <div data-decision-actions className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 *:max-w-full">{children}</div> : null}
    </div>
  );
}

function CancelableDecisionCardFooter({ cancel, leading, children, className }: {
  cancel: DecisionCardCancel;
  leading?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [working, setWorking] = useState(false);

  async function submit() {
    if (working || cancel.busy) return;
    setWorking(true);
    try {
      await cancel.onCancel(reason);
      setOpen(false);
      setReason("");
    } catch {
      // The close reports its own error; keep the note so the person can retry.
    } finally {
      setWorking(false);
    }
  }

  if (!open) {
    return (
      <FooterRow leading={leading} className={className}>
        <Button type="button" size="sm" variant="ghost" data-decision-cancel disabled={cancel.busy} onClick={() => setOpen(true)}>
          Cancel…
        </Button>
        {children}
      </FooterRow>
    );
  }

  return (
    <div className={cn("space-y-3", className)} data-decision-cancel-panel>
      <p className="text-sm text-muted-foreground">
        This closes the request for everyone and sends your note to the agent. It is not an approval.
      </p>
      <Textarea
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        placeholder="Tell the agent why you are cancelling (optional)"
        aria-label="Note for the agent"
        className="min-h-20 bg-card text-sm"
        autoFocus
      />
      <FooterRow leading={leading}>
        <Button type="button" size="sm" variant="ghost" disabled={working} onClick={() => setOpen(false)}>
          Back
        </Button>
        <Button type="button" size="sm" disabled={working || cancel.busy} onClick={() => void submit()}>
          {working ? <><Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />Cancelling…</> : "Cancel request"}
        </Button>
      </FooterRow>
    </div>
  );
}
