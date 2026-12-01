import { describe, expect, it } from "vitest";
import { splitTrailingWaitNotice } from "./TaskChatWaitNotice";

describe("splitTrailingWaitNotice", () => {
  it("splits a trailing wait label off the reply", () => {
    expect(splitTrailingWaitNotice("I'll pick up the setup.\n\nWaiting for Connect OpenAI.")).toEqual({
      body: "I'll pick up the setup.",
      notice: "Waiting for Connect OpenAI",
    });
  });

  it("turns a reply that is only a wait label into a notice", () => {
    expect(splitTrailingWaitNotice("Waiting for Connect OpenAI.")).toEqual({ body: "", notice: "Waiting for Connect OpenAI" });
  });

  it("keeps prose that mentions waiting mid-paragraph", () => {
    const text = "Done with step one.\nWaiting for you to confirm the rest.";
    expect(splitTrailingWaitNotice(text)).toEqual({ body: text, notice: null });
  });
});
