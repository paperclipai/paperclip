import { describe, expect, it } from "vitest";
import { SLACK_TOOLS } from "@paperclipai/shared";
import { slackListCellValue } from "./slack-writes.js";

const updateListItem = SLACK_TOOLS.find(
  (tool) => tool.name === "slack_update_list_item",
)!;
const target = {
  channel: "C012AB3CD",
  file: "F012AB3CD",
  row_id: "Rec012AB3CD",
  column_id: "Col00",
  idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
};

describe("slack_update_list_item", () => {
  it("sends a checkbox value for a checkbox cell", () => {
    expect(slackListCellValue({ checkbox: true })).toEqual({ checkbox: true });
    expect(slackListCellValue({ checkbox: false })).toEqual({
      checkbox: false,
    });
  });

  it("sends rich text for a text cell", () => {
    expect(slackListCellValue({ text: "Done" })).toEqual({
      rich_text: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "text", text: "Done" }],
            },
          ],
        },
      ],
    });
  });

  it("rejects a tool input with both values or with neither", () => {
    for (const input of [target, { ...target, text: "Done", checkbox: true }]) {
      const result = updateListItem.schema.safeParse(input);
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toBe(
        "Supply exactly one of text or checkbox",
      );
    }
  });

  it("accepts text or checkbox in the tool input", () => {
    expect(
      updateListItem.schema.safeParse({ ...target, checkbox: true }).success,
    ).toBe(true);
    expect(
      updateListItem.schema.safeParse({ ...target, text: "Done" }).success,
    ).toBe(true);
    expect(
      updateListItem.schema.safeParse({ ...target, checkbox: "true" }).success,
    ).toBe(false);
  });
});
