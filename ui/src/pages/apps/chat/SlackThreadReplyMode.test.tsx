// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ChatThreadReplyMode } from "@paperclipai/shared";
import { SlackThreadReplyMode } from "./SlackThreadReplyMode";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function selectReplyMode(value: ChatThreadReplyMode | null, inherited: boolean, selected: string) {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  await act(async () => root.render(
    <SlackThreadReplyMode label="Replies" inherited={inherited} value={value} pending={false} onChange={onChange} />,
  ));
  const select = container.querySelector("select")!;
  const shown = select.value;
  const choices = Array.from(select.options, (option) => option.value);
  await act(async () => {
    select.value = selected;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => root.unmount());
  return { shown, choices, onChange };
}

it("offers the three modes for the connection", async () => {
  const { shown, choices, onChange } = await selectReplyMode("every_reply", false, "until_second_person");
  expect(shown).toBe("every_reply");
  expect(choices).toEqual(["every_reply", "until_second_person", "mentions_only"]);
  expect(onChange).toHaveBeenCalledWith("until_second_person");
});

it("lets a channel return to the connection setting", async () => {
  const { shown, choices, onChange } = await selectReplyMode("mentions_only", true, "");
  expect(shown).toBe("mentions_only");
  expect(choices[0]).toBe("");
  expect(onChange).toHaveBeenCalledWith(null);
});
