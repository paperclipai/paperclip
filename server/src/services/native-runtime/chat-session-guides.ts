import { createHash } from "node:crypto";
import type { NativeRuntimeContextSnapshot } from "../../vendor/paperclip-runner/index.js";
import { canonicalNativeRuntimeContextDigest } from "../../vendor/paperclip-runner/index.js";
import {
  AGENT_CHAT_DIRECTIVE,
  COORDINATOR_CHAT_HANDOFF_DIRECTIVE,
  RESPONSIBILITIES_CHAT_DIRECTIVE,
} from "../agent-conversations.js";

const GUIDES = [
  { name: "Paperclip chat guide", text: AGENT_CHAT_DIRECTIVE },
  { name: "Paperclip coordination guide", text: COORDINATOR_CHAT_HANDOFF_DIRECTIVE },
  { name: "Paperclip responsibilities guide", text: RESPONSIBILITIES_CHAT_DIRECTIVE },
].map((guide) => ({
  name: guide.name,
  pattern: new RegExp(guide.text
    .split("/<prefix>/")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("/[^/\\s]+/")),
}));

/**
 * Grok shows its model only about 25,000 characters of a message and puts the
 * rest in a file. The constant chat guides alone are longer than that, so they
 * go into the session instructions, which Grok passes on whole. A changed guide
 * changes the context digest, which starts a new provider session.
 */
export function moveChatGuidesToSession(taskPrompt: string, context: NativeRuntimeContextSnapshot): {
  taskPrompt: string;
  runtimeContext: NativeRuntimeContextSnapshot;
} {
  let prompt = taskPrompt;
  const sections: string[] = [];
  for (const { name, pattern } of GUIDES) {
    const match = pattern.exec(prompt);
    if (!match) continue;
    sections.push(`${name}\n${match[0]}`);
    prompt = prompt.slice(0, match.index)
      + `Follow the ${name} in your session instructions. It applies to this message.`
      + prompt.slice(match.index + match[0].length);
  }
  if (sections.length === 0) return { taskPrompt, runtimeContext: context };
  const { aggregateDigest: _digest, ...snapshot } = context;
  const text = [context.prompt.text, ...sections].join("\n\n");
  const next = {
    ...snapshot,
    prompt: { ...context.prompt, text, digest: createHash("sha256").update(text).digest("hex") },
  };
  return { taskPrompt: prompt, runtimeContext: { ...next, aggregateDigest: canonicalNativeRuntimeContextDigest(next) } };
}
