import { ShieldX, UserX } from "lucide-react";
import {
  describeResponsibleUserDenial,
  type ResponsibleUserDenialCode,
} from "@paperclipai/shared";
import { cn } from "../lib/utils";

/**
 * Renders actionable copy for a responsible-user ("on behalf of") authorization
 * denial. Distinct from a plain agent-lacks-permission failure: here the agent
 * may be allowed, but the human the run acts for is not (or is unavailable).
 *
 * Copy comes from the shared `describeResponsibleUserDenial` contract so every
 * surface stays consistent. Callers should only render this when the failure
 * code is one of the responsible-user denial codes; other denials keep their
 * existing generic error copy.
 */
export function ResponsibleUserDenialNotice({
  code,
  userName,
  className,
}: {
  code: ResponsibleUserDenialCode;
  userName?: string | null;
  className?: string;
}) {
  const copy = describeResponsibleUserDenial(code, { userName });
  const isUnavailable = copy.tone === "unavailable";
  const Icon = isUnavailable ? UserX : ShieldX;

  const tone = isUnavailable
    ? "border-(--rf-held)/70 bg-(--rf-held-bg) text-(--rf-held) dark:border-(--rf-held)/40 dark:bg-(--rf-held-bg)"
    : "border-(--rf-failed)/70 bg-(--rf-failed-bg) text-(--rf-failed) dark:border-(--rf-failed)/40 dark:bg-(--rf-failed-bg)";
  const iconTone = isUnavailable
    ? "text-(--rf-held)"
    : "text-(--rf-failed)";
  const actionTone = isUnavailable
    ? "text-(--rf-held)"
    : "text-(--rf-failed)";

  return (
    <div
      role="status"
      data-testid="responsible-user-denial-notice"
      data-denial-code={code}
      data-denial-tone={copy.tone}
      className={cn("rounded-md border px-3 py-2.5 text-sm", tone, className)}
    >
      <div className="flex items-start gap-2">
        <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", iconTone)} aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium leading-5">{copy.title}</p>
          <p className="leading-5">{copy.description}</p>
          <p className={cn("text-xs leading-5", actionTone)}>{copy.recommendedAction}</p>
        </div>
      </div>
    </div>
  );
}
