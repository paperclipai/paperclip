import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { parseAgentMentionHref, parseProjectMentionHref } from "../../../packages/shared/src/project-mentions.js";
import { submitChatComposer } from "../user-actions.js";
import { JourneyError } from "./types.js";

export async function sendHireHandoffMessage(page: Page, text: string, references: Readonly<{ teammate: string; project: string }>, deadlineAt: number, beforeSubmit?: () => Promise<void>) {
  const timeout = (maximum = 30_000) => {
    const remaining = Math.min(maximum, deadlineAt - Date.now());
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
  const insertDraftText = async (value: string) => {
    const [firstCharacter] = value;
    if (!firstCharacter) return;
    // Typing one character establishes a text node at an empty caret or
    // immediately after a mention chip.
    await editable.pressSequentially(firstCharacter, { timeout: timeout() });
    const remainder = value.slice(firstCharacter.length);
    if (remainder) await page.keyboard.insertText(remainder);
  };
  let operation = "wait-for-editor";
  try {
    await editable.waitFor({ state: "visible", timeout: timeout(30_000) });
    operation = "clear-editor";
    await editable.fill("", { timeout: timeout() });
    let offset = 0;
    for (const token of tokens) {
      operation = `type-${token.kind}-mention`;
      await insertDraftText(text.slice(offset, token.at));
      await insertDraftText(`@${token.name}`);
      operation = `select-${token.kind}-mention`;
      const menu = page.getByTestId("mention-autocomplete-menu");
      const option = menu.getByRole("button").filter({ has: page.getByText(token.name, { exact: true }) });
      await option.first().waitFor({ state: "visible", timeout: timeout() });
      if (await option.count() !== 1) throw new JourneyError("failed", "hire_handoff_mention_ambiguous");
      const chip = editable.locator(`a[data-mention-kind="${token.kind}"]`).last();
      try {
        await option.click({ timeout: timeout() });
      } catch (error) {
        // Pointerdown can commit the mention before Playwright acknowledges the click.
        // Never replay it. Require the visible chip and verify its target below.
        if (!(error instanceof Error && error.name === "TimeoutError") || !await chip.isVisible()) throw error;
      }
      operation = `verify-${token.kind}-mention`;
      await chip.waitFor({ state: "visible", timeout: timeout() });
      operation = `read-${token.kind}-mention`;
      if (await chip.getAttribute("href", { timeout: timeout() }) !== token.href) throw new JourneyError("failed", "hire_handoff_mention_mismatch");
      operation = `restore-${token.kind}-caret`;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      // Mention insertion leaves the caret after one editor-added space. Poll briefly
      // so main-thread load or post-click focus restoration cannot falsely trip the check,
      // then remove that space through the normal keyboard path.
      const caretDeadline = Math.min(deadlineAt, Date.now() + 5_000);
      let hasInsertedSpace = false;
      while (Date.now() < caretDeadline) {
        hasInsertedSpace = await editable.evaluate(element => {
          const selection = element.ownerDocument.getSelection();
          const node = selection?.anchorNode;
          return Boolean(selection?.isCollapsed && node?.nodeType === Node.TEXT_NODE
            && element.contains(node) && selection.anchorOffset > 0
            && node.textContent?.slice(selection.anchorOffset - 1, selection.anchorOffset) === " ");
        }, undefined, { timeout: timeout() });
        if (hasInsertedSpace) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, caretDeadline - Date.now()))));
      }
      if (!hasInsertedSpace) throw new JourneyError("failed", "hire_handoff_caret_mismatch");
      await editable.press("Backspace", { timeout: timeout() });
      offset = token.at + token.markdown.length;
    }
    operation = "complete-draft";
    await insertDraftText(text.slice(offset));
    const hrefs = await editable.locator("a[data-mention-kind]").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
    if (JSON.stringify(hrefs) !== JSON.stringify(tokens.map(token => token.href))) throw new JourneyError("failed", "hire_handoff_mention_mismatch");
    operation = beforeSubmit ? "wait-for-send" : "click-send";
    await submitChatComposer(page, () => timeout(30_000), beforeSubmit && (async () => {
      operation = "save-intent";
      await beforeSubmit();
      operation = "click-send";
    }));
  } catch (error) {
    if (error instanceof JourneyError || operation === "save-intent") throw error;
    const receipt = { operation, cause: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "browser-error" };
    throw new JourneyError("failed", "journey_operation_failed", async directory => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(directory, "hire-handoff-failure.json"), JSON.stringify(receipt), { mode: 0o600 });
    });
  }
}
