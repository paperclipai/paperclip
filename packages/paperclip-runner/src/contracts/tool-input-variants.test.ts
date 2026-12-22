import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../semantic-tools/catalog.js";
import { PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA } from "./completion-result.js";
import { QUESTIONS_PAYLOAD_EXAMPLE, TOOL_INPUT_CORRECTION_EXAMPLES, TOOL_INPUT_VARIANT_TOOLS, toolInputVariantError } from "./tool-input-variants.js";

// The strict input schemas the previous release advertised, with their root
// oneOf/anyOf/allOf/if-then. Calls and receipts saved under them must keep
// exactly the same acceptance after flattening.
const previous = JSON.parse(readFileSync(new URL("../../spec/fixtures/pre-flat-tool-input-schemas.json", import.meta.url), "utf8")) as {
  tools: Record<string, Record<string, unknown>>;
};
const ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
const current = (tool: string) => tool === "paperclip_finish"
  ? PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA
  : CAPABILITY_SEMANTIC_TOOL_CATALOG.find(entry => entry.operationId === tool)!.inputSchema;

const A = "00000000-0000-4000-8000-000000000001";
const question = { id: "q", prompt: "Name?", required: true, answerMode: "text" };
const ask = { idempotencyKey: "k", interactionKind: "questions", title: "T", prompt: "P", continuationPolicy: "wake_assignee" };
const report = { summary: "s", completionClaim: { contractRevision: "r", objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [] };

const corpus: Record<string, unknown[]> = {
  request_human_input: [
    ask, { ...ask, payload: {} }, { ...ask, payload: { questionSet: { questions: [question] } } }, { ...ask, payload: { questions: [] } },
    { ...ask, interactionKind: "confirmation" }, { ...ask, interactionKind: "confirmation", payload: { version: 1 } },
  ],
  paperclip_finish: [
    { ...report, reportedWorkDisposition: "done" }, { ...report, reportedWorkDisposition: "done", continuation: null },
    { ...report, reportedWorkDisposition: "done", continuation: { kind: "response_wake", summary: "s", idempotencyKey: "k" } },
    { ...report, reportedWorkDisposition: "yielded" }, { ...report, reportedWorkDisposition: "yielded", continuation: null },
    { ...report, reportedWorkDisposition: "yielded", continuation: { kind: "response_wake", summary: "s", idempotencyKey: "k" } },
    { ...report, reportedWorkDisposition: "needs_review", continuation: null },
  ],
};

describe("flattened tool input keeps the previous release's acceptance", () => {
  test("every rewritten tool is covered", () => {
    expect(Object.keys(previous.tools).sort()).toEqual([...TOOL_INPUT_VARIANT_TOOLS].sort());
  });

  for (const tool of TOOL_INPUT_VARIANT_TOOLS) {
    test(tool, () => {
      const old = ajv.compile(previous.tools[tool]!);
      const flat = ajv.compile(current(tool) as Record<string, unknown>);
      const cases = corpus[tool]!.map(input => JSON.parse(JSON.stringify(input)) as unknown);
      let accepted = 0;
      for (const input of cases) {
        const accept = flat(input) && toolInputVariantError(tool, input) === null;
        expect({ input, accept }).toEqual({ input, accept: old(input) });
        if (accept) accepted += 1;
      }
      // Both outcomes are exercised for every tool.
      expect(accepted).toBeGreaterThan(0);
      expect(accepted).toBeLessThan(cases.length);
    });
  }
});

test("rejections name what is wrong and how to send it", () => {
  expect(toolInputVariantError("request_human_input", { ...ask, payload: { version: 1 } }))
    .toContain('interactionKind: "questions" requires payload.questionSet');
  expect(toolInputVariantError("paperclip_finish", { ...report, reportedWorkDisposition: "done", continuation: { kind: "response_wake", summary: "s", idempotencyKey: "k" } }))
    .toContain('continuation is only for reportedWorkDisposition: "yielded"');
  expect(toolInputVariantError("connections_search", {})).toBeNull();
  expect(toolInputVariantError("paperclip_finish", { ...report, reportedWorkDisposition: "done" })).toBeNull();
});

test("the questions correction suggests a payload that is admitted", () => {
  const input = { ...ask, payload: structuredClone(QUESTIONS_PAYLOAD_EXAMPLE) };
  expect(ajv.compile(current("request_human_input") as Record<string, unknown>)(input)).toBe(true);
  expect(ajv.compile(previous.tools.request_human_input!)(input)).toBe(true);
  expect(toolInputVariantError("request_human_input", input)).toBeNull();
  expect(toolInputVariantError("request_human_input", { ...ask, payload: { version: 1 } })).toContain(JSON.stringify(QUESTIONS_PAYLOAD_EXAMPLE));
});

// Every JSON object embedded in a message, found by balanced braces.
function embeddedJson(message: string): unknown[] {
  const found: unknown[] = [];
  for (let start = message.indexOf("{"); start !== -1; start = message.indexOf("{", start + 1)) {
    let depth = 0;
    for (let end = start; end < message.length; end += 1) {
      if (message[end] === "{") depth += 1;
      else if (message[end] === "}" && --depth === 0) {
        try { found.push(JSON.parse(message.slice(start, end + 1))); start = end; } catch { /* prose braces */ }
        break;
      }
    }
  }
  return found;
}

test("every corrective example is registered and passes its tool's advertised schema", () => {
  const bases: Record<string, Record<string, unknown>> = { request_human_input: ask };
  for (const example of TOOL_INPUT_CORRECTION_EXAMPLES) {
    const input = { ...bases[example.tool], [example.argument]: structuredClone(example.value) };
    expect(ajv.compile(current(example.tool) as Record<string, unknown>)(input), example.tool).toBe(true);
    expect(toolInputVariantError(example.tool, input), example.tool).toBeNull();
  }
  let shown = 0;
  for (const tool of TOOL_INPUT_VARIANT_TOOLS) {
    for (const input of corpus[tool]!) {
      const message = toolInputVariantError(tool, JSON.parse(JSON.stringify(input)));
      for (const value of message ? embeddedJson(message) : []) {
        shown += 1;
        expect(TOOL_INPUT_CORRECTION_EXAMPLES.some(example => example.tool === tool && JSON.stringify(example.value) === JSON.stringify(value)),
          `${tool}: ${JSON.stringify(value)}`).toBe(true);
      }
    }
  }
  expect(shown).toBeGreaterThan(0);
});


test("a project authorization request names a real project without supplying consent", () => {
  const input = { ...ask, interactionKind: "project_git_authorization", payload: { projectId: A } };
  expect(ajv.compile(current("request_human_input") as Record<string, unknown>)(input)).toBe(true);
  expect(toolInputVariantError("request_human_input", input)).toBeNull();
  expect(toolInputVariantError("request_human_input", { ...input, payload: {} })).toContain("payload.projectId");
});

test("a decision_view request requires non-empty payload.html", () => {
  const input = { ...ask, interactionKind: "decision_view", payload: { html: "<div>Review</div>" } };
  expect(toolInputVariantError("request_human_input", input)).toBeNull();
  expect(toolInputVariantError("request_human_input", { ...input, payload: {} })).toContain("payload.html");
  expect(toolInputVariantError("request_human_input", { ...input, payload: { html: "   " } })).toContain("payload.html");
});
