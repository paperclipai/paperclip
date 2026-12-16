import { useId } from "react";
import type { ChatThreadReplyMode } from "@paperclipai/shared";
import { NativeSelect } from "@/components/ui/select";

export function SlackThreadReplyMode({ label, detail, hideLabel = false, inherited = false, value, pending, onChange }: {
  label: string;
  detail?: string;
  hideLabel?: boolean;
  inherited?: boolean;
  value: ChatThreadReplyMode | null;
  pending: boolean;
  onChange: (value: ChatThreadReplyMode | null) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-2">
      <label htmlFor={id} className={hideLabel ? "sr-only" : "text-sm font-medium"}>{label}</label>
      {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      <NativeSelect
        id={id}
        value={value ?? ""}
        disabled={pending}
        onChange={(event) => onChange((event.target.value || null) as ChatThreadReplyMode | null)}
      >
        {inherited && <option value="">Thread replies: same as the bot setting</option>}
        <option value="every_reply">Answer every reply</option>
        <option value="until_second_person">Answer every reply until a second person writes, then only @mentions</option>
        <option value="mentions_only">Answer only @mentions</option>
      </NativeSelect>
    </div>
  );
}
