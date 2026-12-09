import { type ReactNode, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { RadioCardGroup, type RadioCardOption } from "@/components/ui/radio-card";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const RADIO_CARD_LIMIT = 6;

export function AssignToGroupDialog({
  open,
  title,
  description,
  choiceLabel,
  choices,
  emptyContent,
  describeOutcome,
  pending,
  error,
  onCancel,
  onAssign,
}: {
  open: boolean;
  title: string;
  description: ReactNode;
  choiceLabel: string;
  choices: RadioCardOption[];
  emptyContent: ReactNode;
  describeOutcome: (value: string) => string | null;
  pending: boolean;
  error: string | null;
  onCancel: () => void;
  onAssign: (value: string) => void;
}) {
  const [selected, setSelected] = useState("");

  useEffect(() => {
    if (open) setSelected(choices[0]?.value ?? "");
  }, [open, choices]);

  const outcome = selected ? describeOutcome(selected) : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onCancel(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className={ANALYTICS_MASK_CLASS}>{description}</DialogDescription>
        </DialogHeader>

        {choices.length === 0 ? (
          <div className="text-sm text-muted-foreground">{emptyContent}</div>
        ) : (
          <div className={`space-y-3 ${ANALYTICS_MASK_CLASS}`}>
            {choices.length <= RADIO_CARD_LIMIT ? (
              <RadioCardGroup
                ariaLabel={choiceLabel}
                value={selected}
                disabled={pending}
                className="*:rounded-2xl"
                onValueChange={setSelected}
                options={choices}
              />
            ) : (
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">{choiceLabel}</span>
                <select
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm"
                  value={selected}
                  disabled={pending}
                  onChange={(event) => setSelected(event.target.value)}
                >
                  {choices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.description ? `${choice.title} · ${choice.description}` : choice.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {outcome ? <p className="text-sm text-muted-foreground">{outcome}</p> : null}
          </div>
        )}

        {error ? (
          <InlineBanner tone="warning" compact>
            {error}
          </InlineBanner>
        ) : null}

        <DialogFooter className="flex-row items-center justify-between sm:justify-between">
          <Button variant="ghost" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
          <Button disabled={pending || !selected} onClick={() => onAssign(selected)}>
            {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Assign to group
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
