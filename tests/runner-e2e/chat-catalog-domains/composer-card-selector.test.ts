// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { composerCardSelector } from "./external-support.js";

const card = (id: string) => `<div data-interaction-id="${id}" data-testid="task-chat-interaction">Which server?</div>`;
const shown = (html: string) => { document.body.innerHTML = html; return document.querySelectorAll(composerCardSelector("card")).length; };

it("finds the saved card in the composer on desktop and mobile, and no other card", () => {
  expect(shown(`<section data-testid="task-chat-composer-takeover">${card("card")}</section>`)).toBe(1);
  expect(shown(`<section data-testid="task-chat-composer-takeover" data-interaction-id="card">${card("card")}</section>`)).toBe(1);
  expect(shown(`<section data-testid="task-chat-composer-takeover">${card("other")}</section>`)).toBe(0);
  expect(shown(card("card"))).toBe(0);
});
it("matches the ID that the current interaction card always renders", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../ui/src/components/task-chat/TaskChatInteractionCard.tsx"), "utf8");
  expect(source).toMatch(/id=\{anchorId\} data-interaction-id=\{interaction\.id\}\s+className=\{\s+isSelfScrollingTakeover/);
});
