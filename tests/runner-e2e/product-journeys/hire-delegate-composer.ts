import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { errors, type Page } from "@playwright/test";
import { parseAgentMentionHref, parseProjectMentionHref } from "../../../packages/shared/src/project-mentions.js";
import { submitChatComposer } from "../user-actions.js";
import { JourneyError } from "./types.js";

export async function sendHireHandoffMessage(page: Page, text: string, references: Readonly<{ teammate: string; project: string }>, deadlineAt: number, beforeSubmit?: () => Promise<void>) {
  const timeout = () => {
    const remaining = Math.min(5_000, deadlineAt - Date.now());
    if (remaining <= 0) throw new JourneyError("failed", "hire_handoff_editor_not_ready");
    return remaining;
  };
  const tokens = [references.teammate, references.project].map(markdown => {
    const match = /^\[@([^\]]+)\]\(([^)]+)\)$/.exec(markdown);
    const href = match?.[2], agent = href && parseAgentMentionHref(href), project = href && parseProjectMentionHref(href);
    const at = text.indexOf(markdown);
    if (!match || !href || (!agent && !project) || at < 0 || text.indexOf(markdown, at + markdown.length) >= 0) {
      throw new JourneyError("failed", "hire_handoff_context_unverified");
    }
    return { markdown, href, name: match[1]!, kind: agent ? "agent" : "project", at };
  }).sort((left, right) => left.at - right.at);
  if (tokens[0]!.kind === tokens[1]!.kind) throw new JourneyError("failed", "hire_handoff_context_unverified");
  const composer = page.getByTestId("task-chat-composer-input").last();
  const editable = composer.locator('[contenteditable="true"]').first();
  let operation = "wait-for-editor";
  try {
    await editable.waitFor({ state: "visible", timeout: timeout() });
    operation = "clear-editor";
    await editable.fill("");
    let offset = 0;
    for (const token of tokens) {
      operation = `type-${token.kind}-mention`;
      const prefix = text.slice(offset, token.at);
      if (prefix) await editable.pressSequentially(prefix);
      await editable.pressSequentially(`@${token.name}`);
      operation = `select-${token.kind}-mention`;
      const menu = page.getByTestId("mention-autocomplete-menu");
      const option = menu.getByRole("button").filter({ has: page.getByText(token.name, { exact: true }) });
      await option.first().waitFor({ state: "visible", timeout: timeout() });
      if (await option.count() !== 1) throw new JourneyError("failed", "hire_handoff_mention_ambiguous");
      await option.click({ timeout: timeout() });
      operation = `verify-${token.kind}-mention`;
      const chip = editable.locator(`a[data-mention-kind="${token.kind}"]`).last();
      await chip.waitFor({ state: "visible", timeout: timeout() });
      if (await chip.getAttribute("href") !== token.href) throw new JourneyError("failed", "hire_handoff_mention_mismatch");
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      // Mention insertion leaves the caret after one editor-added space. The
      // next source slice provides the exact whitespace.
      const hasInsertedSpace = await editable.evaluate(element => {
        const selection = element.ownerDocument.getSelection();
        const node = selection?.anchorNode;
        return Boolean(selection?.isCollapsed && node?.nodeType === Node.TEXT_NODE
          && element.contains(node) && selection.anchorOffset > 0
          && node.textContent?.slice(selection.anchorOffset - 1, selection.anchorOffset) === " ");
      });
      if (!hasInsertedSpace) throw new JourneyError("failed", "hire_handoff_caret_mismatch");
      await editable.press("Backspace");
      offset = token.at + token.markdown.length;
    }
    operation = "complete-draft";
    const suffix = text.slice(offset);
    if (suffix) await editable.pressSequentially(suffix);
    const hrefs = await editable.locator("a[data-mention-kind]").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
    if (JSON.stringify(hrefs) !== JSON.stringify(tokens.map(token => token.href))) throw new JourneyError("failed", "hire_handoff_mention_mismatch");
    operation = beforeSubmit ? "wait-for-send" : "click-send";
    await submitChatComposer(page, timeout, beforeSubmit && (async () => {
      operation = "save-intent";
      await beforeSubmit();
      operation = "click-send";
    }));
  } catch (error) {
    // Keep ownership failures on the existing API diagnostic path. A failed
    // click may have submitted already, so the caller must never replay it here.
    if (error instanceof JourneyError || operation === "save-intent") throw error;
    const receipt = { operation, cause: error instanceof errors.TimeoutError ? "timeout" : "browser-error" };
    throw new JourneyError("failed", "journey_operation_failed", async directory => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(directory, "hire-handoff-failure.json"), JSON.stringify(receipt), { mode: 0o600 });
    });
  }
}
