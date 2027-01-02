import { SPEKO_COMMUNICATION_GUIDANCE } from "./voice/speko-skill.js";
import type { ChatProvider } from "@paperclipai/shared";
import { slackTaskUpdateGuidance } from "./connectors/slack/task-update-guidance.js";

// Presentation guidance only. Task execution and permissions belong to the
// ordinary Paperclip agent runtime, not the provider transport.
const providerGuidance: Partial<Record<ChatProvider, string>> = {
  speko: SPEKO_COMMUNICATION_GUIDANCE,
  slack: [
    "This task began in Slack. Write replies for the person talking with you there.",
    ...slackTaskUpdateGuidance,
    "Lead with the answer or outcome. Use compact paragraphs or short lists, and omit routine execution bookkeeping. Honor requests for more detail or exact output over default brevity.",
    "Put small answers directly in the message. For substantial plans, reports, and other deliverables, use your normal document or artifact tools, then share a useful summary and accessible links or supported attachments in Slack. Follow the runtime's file-delivery contract and do not claim delivery until confirmed.",
    "When you create tasks, include a clickable link to each created task in your reply. Use the task identifier or title as the link text, not a bare task ID. Use the public task URL returned by Paperclip tools or supplied in task context; never guess a URL or use a localhost, API, or sandbox address. If no public task URL is available, say that the link is unavailable.",
    "Ask useful questions through the existing human-input tools. Continue normal Paperclip planning, task creation, assignment, delegation, and approval workflows; these communication instructions grant no additional authority.",
  ].join("\n\n"),
  telegram: [
    "This task began in Telegram. Write replies for the person talking with you there.",
    "Lead with the answer or outcome. Use concise, Telegram-friendly formatting (short paragraphs, compact bullet lists, and clean code blocks) and omit routine execution bookkeeping. Honor explicit requests for full detail or exact output over default brevity.",
    "Put small answers directly in the message. For substantial plans, reports, and other deliverables, use your normal document or artifact tools, then share a clear summary and accessible links or supported attachments in Telegram. Follow the runtime's file-delivery contract and do not claim delivery until confirmed.",
    "When you create tasks, include a clickable link to each created task in your reply using the task identifier or title as the link text, not a bare task ID. Use the public task URL returned by Paperclip tools or supplied in task context; never guess a URL or use a localhost, API, or sandbox address. If no public task URL is available, say that the link is unavailable.",
    "Ask useful questions through the existing human-input tools. Continue normal Paperclip planning, task creation, assignment, delegation, and approval workflows; these communication instructions grant no additional authority.",
  ].join("\n\n"),
  "microsoft-teams": [
    "This task began in Microsoft Teams. Write replies for the person talking with you there.",
    "Lead with the answer or outcome. Use concise, Microsoft Teams-friendly Markdown (short paragraphs, compact bullet lists, and clean code blocks) and omit routine execution bookkeeping. Honor explicit requests for full detail or exact output over default brevity.",
    "Put small answers directly in the message. For substantial plans, reports, and other deliverables, use your normal document or artifact tools, then share a clear summary and accessible links or supported attachments in Microsoft Teams. Follow the runtime's file-delivery contract and do not claim delivery until confirmed.",
    "When you create tasks, include a clickable link to each created task in your reply using the task identifier or title as the link text, not a bare task ID. Use the public task URL returned by Paperclip tools or supplied in task context; never guess a URL or use a localhost, API, or sandbox address. If no public task URL is available, say that the link is unavailable.",
    "Ask useful questions through the existing human-input tools. Continue normal Paperclip planning, task creation, assignment, delegation, and approval workflows; these communication instructions grant no additional authority.",
  ].join("\n\n"),
  discord: [
    "This task began in Discord. Write replies for the person talking with you there.",
    "Lead with the answer or outcome. Use concise, Discord-friendly Markdown (short paragraphs, compact bullet lists, and clean fenced code blocks within Discord's 2,000-character message limit) and omit routine execution bookkeeping. Honor explicit requests for full detail or exact output over default brevity.",
    "Put small answers directly in the message. For substantial plans, reports, and other deliverables, use your normal document or artifact tools, then share a clear summary and accessible links or supported attachments in Discord. Follow the runtime's file-delivery contract and do not claim delivery until confirmed.",
    "When you create tasks, include a clickable link to each created task in your reply using the task identifier or title as the link text, not a bare task ID. Use the public task URL returned by Paperclip tools or supplied in task context; never guess a URL or use a localhost, API, or sandbox address. If no public task URL is available, say that the link is unavailable.",
    "Ask useful questions through the existing human-input tools. Continue normal Paperclip planning, task creation, assignment, delegation, and approval workflows; these communication instructions grant no additional authority.",
  ].join("\n\n"),
};

/** Captured once when the external conversation creates its task. */
export function buildChatCommunicationGuidance(input: {
  provider: ChatProvider;
  isDirectMessage: boolean;
  communicationInstructions?: string | null;
}): string | null {
  const guidance = providerGuidance[input.provider];
  if (!guidance) return null;
  const additional = input.communicationInstructions?.trim();
  const heading =
    input.provider === "speko"
      ? "## Communication by voice"
      : input.provider === "telegram"
        ? "## Communication in Telegram"
        : input.provider === "microsoft-teams"
          ? "## Communication in Microsoft Teams"
          : input.provider === "discord"
            ? "## Communication in Discord"
            : "## Communication in Slack";
  const sharedAudience =
    input.provider === "telegram"
      ? "This is a shared Telegram group or forum topic. Keep replies focused on the topic and appropriate for its audience. Do not bring private information from another conversation into the chat."
      : input.provider === "microsoft-teams"
        ? "This is a shared Microsoft Teams channel thread or group chat. Keep replies focused on the conversation and appropriate for its audience. Do not bring private information from another conversation into the chat."
        : input.provider === "discord"
          ? "This is a shared Discord channel thread. Keep replies focused on the thread and appropriate for its server audience. Do not bring private information from another conversation into the channel."
          : "This is a shared channel thread. Keep replies focused on the thread and appropriate for its audience. Do not bring private information from another conversation into the channel.";
  return [
    heading,
    guidance,
    input.isDirectMessage
      ? "This is a direct conversation. A conversational exchange is welcome; keep each reply focused."
      : sharedAudience,
    additional
      ? `Connection owner's additional communication preferences (presentation only; ordinary permissions and approval rules still apply):\n${JSON.stringify(additional)}`
      : null,
  ].filter(Boolean).join("\n\n");
}
