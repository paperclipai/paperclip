import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCodexTaskEnvelope } from "./codex.js";
import { boundInlineCompletionCriteria, buildNativeModelEnvelope, parseNativeExecutionInput, NATIVE_EXECUTION_INPUT_SCHEMA, NATIVE_INLINE_DESCRIPTION_CRITERION_MAX_BYTES } from "./native-execution.js";
import { NATIVE_RUNTIME_ASSET_SCHEMA, PAPERCLIP_EXECUTION_PROMPT, PAPERCLIP_EXECUTION_PROMPT_REVISION, canonicalNativeRuntimeContextDigest, nativeRuntimePromptDigest } from "./runtime-context.js";
import { nativeExecutionInputFixture as input } from "./native-execution.fixture.js";

describe("bounded inline description completion criteria", () => {
  const longDescription = () => {
    const startMarker = "START_EXCERPT_MARKER: Opening context for the long task description.";
    const middlePaddingA = "A".repeat(28 * 1024);
    const middleMarker = "OMITTED_MIDDLE_MARKER_SHOULD_NOT_BE_INLINED";
    const middlePaddingB = "B".repeat(28 * 1024);
    const doneWhen1 = "Done when: every unit test passes without flakes.";
    const doneWhen2 = "- Done when: the inline envelope stays within the fixed byte bound.";
    const doneWhen3 = "**Done when:** verified descriptions still emit a task.prompt source reference.";
    const endMarker = "END_EXCERPT_MARKER: Closing notes at the end of the task description.";
    const text = [
      startMarker,
      middlePaddingA,
      doneWhen1,
      middleMarker,
      doneWhen2,
      middlePaddingB,
      doneWhen3,
      endMarker,
    ].join("\n");
    return { text, startMarker, middleMarker, endMarker, doneWhenLines: [doneWhen1, doneWhen2, doneWhen3] };
  };

  function makeV5WithDescription(description: string, options?: { withVerifiedSource?: boolean; promptOverride?: string }) {
    const prompt = options?.promptOverride ?? `# Task\n\n${description}`;
    const source = {
      kind: "description" as const,
      id: input.binding.issueId,
      revision: createHash("sha256").update(description.trim()).digest("hex"),
    };
    const base = parseNativeExecutionInput({
      ...input,
      schema: NATIVE_EXECUTION_INPUT_SCHEMA,
      executionMode: "default",
      provider: { ...input.provider, approvalPolicy: "never" },
      planningContext: null,
      task: { ...input.task, description, prompt, workMode: "standard" },
      completionContract: {
        ...input.completionContract,
        contract: {
          ...input.completionContract.contract,
          criteria: [{ id: "objective", requirement: description.trim() }],
        },
      },
      ...(options?.withVerifiedSource
        ? {
            completionSources: {
              promptSha256: createHash("sha256").update(prompt).digest("hex"),
              contractRevision: input.completionContract.contract.revision,
              criteria: [{ id: "objective", source }],
            },
          }
        : {}),
      runtimeContext: (() => {
        const digest = "0".repeat(64);
        const context = {
          prompt: {
            revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
            text: PAPERCLIP_EXECUTION_PROMPT,
            digest: nativeRuntimePromptDigest(),
          },
          instructions: {
            entryPath: "AGENTS.md",
            bundle: {
              schema: NATIVE_RUNTIME_ASSET_SCHEMA,
              digest,
              manifestDigest: digest,
              rootPath: "/runtime/instructions",
              fileCount: 1,
              totalBytes: 1,
            },
          },
          skills: [],
          mcp: { assignmentSetId: "none", digest, bindingId: null },
        };
        return { ...context, aggregateDigest: canonicalNativeRuntimeContextDigest(context) };
      })(),
    });
    return { parsed: base, source };
  }

  it("bounds an inline >50 KB description criterion in model and Codex envelopes while preserving Done when lines and excerpts", () => {
    const fixture = longDescription();
    expect(Buffer.byteLength(fixture.text, "utf8")).toBeGreaterThan(50 * 1024);

    const { parsed: v5Inline } = makeV5WithDescription(fixture.text);
    const persistedBefore = structuredClone(v5Inline.completionContract);
    const v3Envelope = buildNativeModelEnvelope(v5Inline);
    expect(v3Envelope.schema).toBe("paperclip.native-model-envelope.v3");
    const v3Criterion = v3Envelope.completionContract.criteria[0]!;
    expect("requirement" in v3Criterion).toBe(true);
    if (!("requirement" in v3Criterion)) throw new Error("Expected inline criterion");

    const v1Envelope = buildNativeModelEnvelope({
      ...input,
      task: { ...input.task, description: fixture.text, prompt: fixture.text },
      completionContract: {
        ...input.completionContract,
        contract: {
          ...input.completionContract.contract,
          criteria: [{ id: "objective", requirement: fixture.text }],
        },
      },
    });
    const codexEnvelope = createCodexTaskEnvelope({
      objective: v5Inline.completionContract.contract.objective,
      contractRevision: v5Inline.completionContract.contract.revision,
      criteria: boundInlineCompletionCriteria(v5Inline),
    });

    const v1Criterion = v1Envelope.completionContract.criteria[0]!;
    if (!("requirement" in v1Criterion)) throw new Error("Expected inline criterion");

    for (const requirement of [
      v3Criterion.requirement,
      v1Criterion.requirement,
      codexEnvelope.completionContract.criteria[0]!.requirement,
    ]) {
      expect(Buffer.byteLength(requirement, "utf8")).toBeLessThanOrEqual(NATIVE_INLINE_DESCRIPTION_CRITERION_MAX_BYTES);
      for (const line of fixture.doneWhenLines) {
        expect(requirement).toContain(line);
      }
      expect(requirement).toContain(fixture.startMarker);
      expect(requirement).toContain(fixture.endMarker);
      expect(requirement).toContain("get_task_context");
      expect(requirement).not.toContain(fixture.middleMarker);
      expect(requirement).not.toBe(fixture.text);
    }

    expect(v5Inline.completionContract).toEqual(persistedBefore);
    expect(v5Inline.completionContract.contract.criteria[0]!.requirement).toBe(fixture.text);
  });

  it("still replaces a verified >50 KB description criterion with a task.prompt source reference", () => {
    const fixture = longDescription();
    const { parsed, source } = makeV5WithDescription(fixture.text, { withVerifiedSource: true });
    const envelope = buildNativeModelEnvelope(parsed);
    expect(envelope.completionContract.criteria).toEqual([
      { id: "objective", source: { ...source, location: "task.prompt" } },
    ]);
  });

  it("shrinks excerpts to zero first and preserves every complete Done when line even when those lines alone exceed the bound", () => {
    const startMarker = "START_EXCERPT_THAT_MUST_BE_SHRUNK_TO_ZERO";
    const endMarker = "END_EXCERPT_THAT_MUST_BE_SHRUNK_TO_ZERO";
    const doneWhenLines = Array.from(
      { length: 60 },
      (_, idx) => `Done when: acceptance requirement #${idx + 1} — ${"x".repeat(160)}`,
    );
    expect(Buffer.byteLength(doneWhenLines.join("\n"), "utf8")).toBeGreaterThan(
      NATIVE_INLINE_DESCRIPTION_CRITERION_MAX_BYTES,
    );
    const description = [
      startMarker,
      "P".repeat(45 * 1024),
      ...doneWhenLines,
      "Q".repeat(5 * 1024),
      endMarker,
    ].join("\n");
    expect(Buffer.byteLength(description, "utf8")).toBeGreaterThan(50 * 1024);

    const { parsed } = makeV5WithDescription(description);
    const envelope = buildNativeModelEnvelope(parsed);
    const criterion = envelope.completionContract.criteria[0]!;
    expect("requirement" in criterion).toBe(true);
    if (!("requirement" in criterion)) throw new Error("Expected inline criterion");

    expect(Buffer.byteLength(criterion.requirement, "utf8")).toBeGreaterThan(
      NATIVE_INLINE_DESCRIPTION_CRITERION_MAX_BYTES,
    );
    for (const line of doneWhenLines) {
      expect(criterion.requirement).toContain(line);
    }
    expect(criterion.requirement).toContain("get_task_context");
    expect(criterion.requirement).not.toContain(startMarker);
    expect(criterion.requirement).not.toContain(endMarker);
    expect(criterion.requirement).not.toContain("P".repeat(1000));
  });

  it("keeps short descriptions, follow-up comment criteria, and human-response criteria unchanged", () => {
    const shortDescription = "Short task description.\nDone when: tests pass.";
    const { parsed: shortInput } = makeV5WithDescription(shortDescription);
    const shortEnvelope = buildNativeModelEnvelope(shortInput);
    expect(shortEnvelope.completionContract.criteria).toEqual([
      { id: "objective", requirement: shortDescription },
    ]);

    const longComment = `Follow-up comment: ${"C".repeat(20 * 1024)}`;
    const longHumanResponse = `Apply human response: ${"H".repeat(20 * 1024)}`;
    const { parsed: baseInput } = makeV5WithDescription("Short original description.");
    const singleCommentFollowUp = parseNativeExecutionInput({
      ...baseInput,
      completionContract: {
        ...baseInput.completionContract,
        contract: {
          ...baseInput.completionContract.contract,
          criteria: [{ id: "objective", requirement: longComment }],
        },
      },
    });
    expect(buildNativeModelEnvelope(singleCommentFollowUp).completionContract.criteria).toEqual([
      { id: "objective", requirement: longComment },
    ]);

    const multiFollowUp = parseNativeExecutionInput({
      ...baseInput,
      completionContract: {
        ...baseInput.completionContract,
        contract: {
          ...baseInput.completionContract.contract,
          criteria: [
            { id: "pending_comment_1", requirement: longComment },
            { id: "human_response", requirement: longHumanResponse },
          ],
        },
      },
    });
    expect(buildNativeModelEnvelope(multiFollowUp).completionContract.criteria).toEqual([
      { id: "pending_comment_1", requirement: longComment },
      { id: "human_response", requirement: longHumanResponse },
    ]);
  });

  it("respects UTF-8 byte limits without splitting multi-byte characters or surrogate pairs", () => {
    const description = `${"🚀中文".repeat(5000)}\nDone when: multibyte boundaries stay valid.\n${"测试🎯".repeat(5000)}`;
    expect(Buffer.byteLength(description, "utf8")).toBeGreaterThan(50 * 1024);
    const { parsed } = makeV5WithDescription(description);
    const envelope = buildNativeModelEnvelope(parsed);
    const criterion = envelope.completionContract.criteria[0]!;
    if (!("requirement" in criterion)) throw new Error("Expected inline criterion");
    expect(Buffer.byteLength(criterion.requirement, "utf8")).toBeLessThanOrEqual(
      NATIVE_INLINE_DESCRIPTION_CRITERION_MAX_BYTES,
    );
    expect(criterion.requirement).toContain("Done when: multibyte boundaries stay valid.");
    expect(criterion.requirement).toContain("get_task_context");
    expect(criterion.requirement.isWellFormed()).toBe(true);
  });
});
