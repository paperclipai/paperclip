import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import { DUET_URL } from "../lib/duet-setup-prompt";

export function expiredAssignmentWarning(presentation?: TaskInterruptionPresentation | null) {
  if (presentation?.state !== "failed") return null;
  switch (presentation.expiredAcceptedAssignment) {
    case "openai_dot":
      return <>The assignment expired after acceptance. Dot may still be working. Check your Dot conversation in{" "}
        <a className="underline underline-offset-2" href="https://chatgpt.com/" target="_blank" rel="noopener noreferrer">ChatGPT</a> before retrying.</>;
    case "grok_bot":
      return <>The assignment expired after acceptance. Grok Bot may still be working. Check the desktop app and review any recovery hold in Runtime before retrying.</>;
    case "claude_duet":
      return <>The assignment expired after acceptance. Claude Duet may still be working.{" "}
        <a className="underline underline-offset-2" href={DUET_URL} target="_blank" rel="noopener noreferrer">Check Claude Duet</a> before retrying.</>;
    default:
      return null;
  }
}
