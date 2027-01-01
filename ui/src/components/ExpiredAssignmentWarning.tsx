import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import { DUET_URL } from "../lib/duet-setup-prompt";

export function expiredAssignmentWarning(presentation?: TaskInterruptionPresentation | null) {
  if (presentation?.state !== "failed" || presentation.expiredAcceptedAssignment !== "claude_duet") return null;
  return <>The assignment expired after acceptance. Claude Duet may still be working.{" "}
    <a className="underline underline-offset-2" href={DUET_URL} target="_blank" rel="noopener noreferrer">Check Claude Duet</a> before retrying.</>;
}
