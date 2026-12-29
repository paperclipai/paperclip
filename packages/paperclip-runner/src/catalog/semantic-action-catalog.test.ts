import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { createTaskAction } from "../protocol-actions/create-task.js";
import { finishTaskAction } from "../protocol-actions/finish-task.js";
import { createProjectAction } from "../protocol-actions/create-project.js";
import { readDocumentAction } from "../protocol-actions/read-document.js";
import { writeDocumentAction } from "../protocol-actions/write-document.js";
import { listDocumentRevisionsAction } from "../protocol-actions/list-document-revisions.js";
import { listRoutinesAction } from "../protocol-actions/list-routines.js";
import { updateRoutineAction } from "../protocol-actions/update-routine.js";
import {
  REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH,
  REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH,
  requestHumanInputAction,
} from "../protocol-actions/request-human-input.js";

import {
  PAPERCLIP_SEMANTIC_ACTION_CATALOG,
  canonicalPaperclipSemanticActionCatalog,
  paperclipSemanticAction,
} from "./semantic-action-catalog.js";

const packageRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

describe("semantic action catalog", () => {
  it("advertises bounded context paging without adding another tool grant", () => {
    const schema = paperclipSemanticAction("get_task_context")!.inputSchema;
    const validate = new Ajv2020({ strict: true }).compile(schema);
    expect(validate({})).toBe(true);
    expect(validate({ view: "full", offset: 32_000, contextDigest: "a".repeat(64) })).toBe(true);
    expect(validate({ view: "full", offset: -1 })).toBe(false);
    expect(validate({ taskId: "another-task" })).toBe(false);
  });
  it.each([readDocumentAction, writeDocumentAction, listDocumentRevisionsAction])(
    "$id uses the same normalized key contract on every tool surface",
    (action) => {
      const ajv = new Ajv2020({ strict: true });
      const schemas = [
        action.live.descriptor.inputSchema.properties.key,
        action.scenario.descriptor.inputSchema.properties.key,
        paperclipSemanticAction(action.id)!.inputSchema.properties!.key,
      ];
      for (const schema of schemas) {
        const validate = ajv.compile(schema);
        for (const key of ["reconciliation", "Reconciliation", "K", " ".repeat(56) + "a".repeat(64)]) {
          expect(validate(key), key).toBe(true);
        }
        for (const key of ["reconciliation.md", "../document", "a".repeat(65), " ".repeat(57) + "a".repeat(64)]) {
          expect(validate(key), key).toBe(false);
        }
      }
    },
  );
  it("limits project repository URLs to HTTPS GitHub repository paths on both tool surfaces", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true });
    for (const schema of [createProjectAction.live.descriptor.inputSchema, paperclipSemanticAction("create_project")!.inputSchema]) {
      const validate = ajv.compile(schema);
      const input = { name: "Project", idempotencyKey: "create-project-1" };
      expect(validate({ ...input, repositoryUrls: ["https://github.com/org/repo", "https://github.com/org/other.git/"] })).toBe(true);
      for (const url of [
        "http://github.com/org/repo", "file:///etc/passwd", "data:text/plain,repo",
        "https://localhost/org/repo", "https://127.0.0.1/org/repo", "https://10.0.0.1/org/repo",
        "https://github.com.evil.test/org/repo", "https://token@github.com/org/repo",
        "https://github.com:8443/org/repo", "https://github.com/org/repo?token=secret",
        "https://github.com/org/repo#fragment", "https://github.com/org/repo/tree/main",
        "https://github.com/../repo", "https://github.com/org/..",
      ]) expect(validate({ ...input, repositoryUrls: [url] }), url).toBe(false);
    }
  });

  it("advertises human assignment in both task creation contracts", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true });
    for (const schema of [createTaskAction.live.descriptor.inputSchema, paperclipSemanticAction("create_task")!.inputSchema]) {
      const validate = ajv.compile(schema);
      const input = { title: "Hello", idempotencyKey: "hello", assigneeUserId: "company-owner" };
      expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...input, assigneeUserId: null })).toBe(true);
      expect(validate({ ...input, assigneeUserId: 42 })).toBe(false);
      expect(validate({ ...input, undeclaredField: true })).toBe(false);
    }
  });

  it("advertises per-task model, modelTier, and reasoningEffort overrides in both task creation contracts", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true });
    for (const schema of [createTaskAction.live.descriptor.inputSchema, paperclipSemanticAction("create_task")!.inputSchema]) {
      const validate = ajv.compile(schema);
      const base = { title: "Brainstorm with frontier model", idempotencyKey: "frontier-1", assigneeActorId: "agent-1" };
      expect(validate({ ...base, modelTier: "frontier" }), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...base, model: "gpt-6-astra", reasoningEffort: "ultra" }), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...base, model: null, modelTier: null, reasoningEffort: null }), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...base, modelTier: "invalid-tier" })).toBe(false);
      expect(validate({ ...base, reasoningEffort: "extreme" })).toBe(false);
    }
    const validateOut = ajv.compile(createTaskAction.live.descriptor.outputSchema);
    expect(validateOut({
      commandId: "create-task-1",
      disposition: "applied",
      stateRevision: 1,
      entityRefs: ["task-1"],
      scheduledWakeIds: ["wake-1"],
      task: {
        id: "task-1",
        identifier: "PAP-1",
        parentId: null,
        status: "todo",
        assigneeActorId: "agent-1",
        modelOverride: { model: "gpt-6-astra", modelTier: "frontier", reasoningEffort: "ultra" },
      },
    }), JSON.stringify(validateOut.errors)).toBe(true);
  });

  it("shows a labeled task creation example that both native tool contracts accept", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true });
    const example: Record<string, unknown> = createTaskAction.examples.call.input;
    expect(example.kvLabels).toEqual([expect.objectContaining({
      key: expect.any(String),
      value: expect.any(String),
    })]);
    for (const schema of [createTaskAction.live.descriptor.inputSchema, paperclipSemanticAction("create_task")!.inputSchema]) {
      expect(schema.properties?.kvLabels?.description).toContain(JSON.stringify(example.kvLabels));
      const validate = ajv.compile(schema);
      expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...example, kvLabels: { stage: "verify" } })).toBe(false);
      expect(validate({ title: "Unlabeled task", idempotencyKey: "unlabeled-task" })).toBe(true);
    }
  });

  it("accepts project handoff receipts and preserves ordinary child task receipts", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true });
    const validate = ajv.compile(createTaskAction.live.descriptor.outputSchema);
    const receipt = {
      commandId: "create-task-1", disposition: "applied", stateRevision: 1,
      entityRefs: ["task-1"], scheduledWakeIds: ["wake-1"],
      task: { id: "task-1", identifier: "CHAT-1", parentId: null, projectId: "project-1", status: "todo", assigneeActorId: "agent-1" },
    };
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    const paused = { ...receipt, scheduledWakeIds: [], wake: { status: "skipped", reason: "agent.not_invokable" } };
    expect(validate(paused), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...paused, wake: { status: "skipped" } })).toBe(false);
    const { projectId: _projectId, ...childTask } = receipt.task;
    expect(validate({ ...receipt, task: { ...childTask, parentId: "parent-1" } })).toBe(true);
    expect(validate({ ...receipt, task: { ...receipt.task, projectId: 42 } })).toBe(false);
    expect(validate({ ...receipt, task: { ...receipt.task, parentId: "" } })).toBe(false);
  });

  it("defines one immutable v1 declaration for each Codex-spine action", () => {
    const operationIds = PAPERCLIP_SEMANTIC_ACTION_CATALOG.map(
      (action) => action.operationId,
    );

    expect(operationIds).toHaveLength(72);
    expect(operationIds).toContain("search_routine_templates");
    expect(operationIds).toContain("get_routine_template");
    expect(operationIds).toContain("recommend_routine_template");
    expect(operationIds).toContain("create_routine_template");
    expect(operationIds).toContain("set_task_monitor");
    expect(operationIds).toContain("send_chat_message");
    expect(new Set(operationIds).size).toBe(operationIds.length);
    expect(operationIds).not.toContain("generic_api_request");
    expect(Object.isFrozen(PAPERCLIP_SEMANTIC_ACTION_CATALOG)).toBe(true);
    expect(
      Object.isFrozen(paperclipSemanticAction("write_document")?.inputSchema),
    ).toBe(true);
  });

  it("declares hire_agent as a native identity-only mutation", () => {
    const hire = paperclipSemanticAction("hire_agent");
    expect(hire).toMatchObject({
      effect: "write",
      requiredClaims: ["delegation:agents:create"],
      allowedModes: ["standard", "skill_test"],
    });
    expect(hire?.inputSchema.properties).not.toHaveProperty("adapterConfig");
    expect(hire?.inputSchema.properties).not.toHaveProperty("env");
  });

  it("keeps each live action's required claims in the catalog", () => {
    for (const action of [listRoutinesAction, updateRoutineAction]) {
      expect(paperclipSemanticAction(action.id)?.requiredClaims).toEqual(action.live.descriptor.requiredClaims);
    }
    expect(paperclipSemanticAction("list_routines")?.requiredClaims).toEqual(["routines:read"]);
  });

  it("keeps request_human_input title and prompt bounds aligned across both tool surfaces", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: false });
    const title = "t".repeat(REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH);
    const prompt = "p".repeat(REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH);
    const input = {
      idempotencyKey: "bounds-check",
      interactionKind: "confirmation",
      title,
      prompt,
      continuationPolicy: "wake_assignee",
    };
    for (const schema of [
      requestHumanInputAction.live.descriptor.inputSchema,
      paperclipSemanticAction("request_human_input")!.inputSchema,
    ]) {
      expect(schema.properties?.title).toMatchObject({ maxLength: REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH });
      expect(schema.properties?.prompt).toMatchObject({ maxLength: REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH });
      const validate = ajv.compile(schema);
      expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
      expect(validate({ ...input, title: `${title}t` })).toBe(false);
      expect(validate({ ...input, prompt: `${prompt}p` })).toBe(false);
    }
  });

  it("compiles every operation input and output schema", () => {
    const ajv = new Ajv2020({
      allErrors: true,
      allowUnionTypes: true,
      strict: true,
    });

    for (const action of PAPERCLIP_SEMANTIC_ACTION_CATALOG) {
      expect(
        () => ajv.compile(action.inputSchema),
        `${action.operationId} input`,
      ).not.toThrow();
      expect(
        () => ajv.compile(action.outputSchema),
        `${action.operationId} output`,
      ).not.toThrow();
    }
  });

  it("keeps bounded mutation inputs and rejects undeclared fields", () => {
    const ajv = new Ajv2020({
      allErrors: true,
      allowUnionTypes: true,
      strict: true,
    });
    const writeDocument = paperclipSemanticAction("write_document");
    const taskContext = paperclipSemanticAction("get_task_context");
    expect(writeDocument).toBeDefined();
    expect(taskContext).toBeDefined();

    const validateWrite = ajv.compile(writeDocument!.inputSchema);
    expect(
      validateWrite({
        idempotencyKey: "write-1",
        key: "plan",
        title: "Plan",
        body: "A bounded body",
        baseRevisionId: null,
      }),
    ).toBe(true);
    expect(
      validateWrite({
        key: "plan",
        title: "Plan",
        body: "Body",
        baseRevisionId: null,
      }),
    ).toBe(false);

    const validateContext = ajv.compile(taskContext!.inputSchema);
    expect(validateContext({})).toBe(true);
    expect(validateContext({ companyId: "forged-company" })).toBe(false);
  });

  it("matches the checked-in generated inventory byte for byte", async () => {
    const generated = await readFile(
      resolve(packageRoot, "generated/semantic-action-catalog.json"),
      "utf8",
    );

    expect(generated).toBe(canonicalPaperclipSemanticActionCatalog());
  });

  it("keeps finish_task optional output and schemaBlocks aligned across action, scenario, and semantic catalog", () => {
    const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: true });
    for (const schema of [
      finishTaskAction.live.descriptor.inputSchema,
      paperclipSemanticAction("finish_task")!.inputSchema,
    ]) {
      const validate = ajv.compile(schema);
      expect(validate({ idempotencyKey: "fin-1", summary: "Done" })).toBe(true);
      expect(validate({ idempotencyKey: "fin-2", summary: "Done", output: { passed: true, total: 1 } })).toBe(true);
      expect(validate({
        idempotencyKey: "fin-3",
        summary: "Done",
        schemaBlocks: [{ schema: "finding", version: 1, data: { severity: "low", title: "Ok" } }],
      })).toBe(true);
      expect(validate({
        idempotencyKey: "fin-4",
        summary: "Done",
        schemaBlocks: [{ schema: "finding", version: 1, dataJson: '{"severity":"low","title":"Ok"}' }],
      })).toBe(true);
      expect(validate({ idempotencyKey: "fin-5", summary: "Done", output: ["not-object"] })).toBe(false);
      expect(validate({
        idempotencyKey: "fin-6",
        summary: "Done",
        schemaBlocks: [{ schema: "finding", version: 1, data: {}, dataJson: "{}" }],
      })).toBe(false);
      expect(validate({
        idempotencyKey: "fin-33",
        summary: "Done",
        schemaBlocks: Array.from({ length: 33 }, (_, idx) => ({
          schema: "finding",
          version: 1,
          data: { severity: "low", title: `Item ${idx}` },
        })),
      })).toBe(false);
      expect(validate({ idempotencyKey: "fin-7", summary: "Done", undeclared: true })).toBe(false);
    }
    const validateScenario = ajv.compile(finishTaskAction.scenario.descriptor.inputSchema);
    expect(validateScenario({ summary: "Done" })).toBe(true);
    expect(validateScenario({ summary: "Done", output: { ok: true } })).toBe(true);
    expect(validateScenario({
      summary: "Done",
      schemaBlocks: [{ schema: "finding", version: 1, dataJson: "{}" }],
    })).toBe(true);
    expect(validateScenario({ summary: "Done", output: "bad" })).toBe(false);
    expect(validateScenario({
      summary: "Done",
      schemaBlocks: Array.from({ length: 33 }, (_, idx) => ({
        schema: "finding",
        version: 1,
        data: { severity: "low", title: `Scenario item ${idx}` },
      })),
    })).toBe(false);
  });

  it("does not carry executable authorization or binding hooks", () => {
    for (const action of PAPERCLIP_SEMANTIC_ACTION_CATALOG) {
      const keys = Object.keys(action);
      expect(keys).not.toContain("authorize");
      expect(keys).not.toContain("execute");
      expect(keys).not.toContain("binding");
    }
  });
});
