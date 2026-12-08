import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { questionPayloadSchema } from "./question-payload-schema.js";

describe("request_human_input question payload schema", () => {
  const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: false });
  const validate = ajv.compile(questionPayloadSchema);
  const payload = (customAnswer?: Record<string, unknown>) => ({
    version: 1,
    questionSet: {
      schema: "paperclip.question_set.v1",
      questions: [{
        id: "team", prompt: "Which team?", required: true, answerMode: "single_select",
        options: [{ id: "ops", label: "Ops" }, { id: "eng", label: "Engineering" }],
        ...(customAnswer ? { customAnswer } : {}),
      }],
    },
  });

  // The guidance says a label or placeholder names the default Other answer,
  // and enabled:false turns it off; Paperclip fills in the rest.
  it.each([
    ["the default", undefined],
    ["a label alone", { label: "Another team" }],
    ["a placeholder alone", { placeholder: "Team name" }],
    ["an explicit opt-out", { enabled: false }],
    ["an explicit opt-in", { enabled: true, label: "Another team" }],
  ])("accepts %s for the written Other answer", (_name, customAnswer) => {
    expect(validate(payload(customAnswer)), JSON.stringify(validate.errors)).toBe(true);
  });
});
