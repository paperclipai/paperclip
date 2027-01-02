import { readFileSync } from "node:fs";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { buildNativeModelEnvelope } from "../vendor/paperclip-runner/index.js";
import { describe, expect, it, vi } from "vitest";
import { McpOAuthError } from "../services/public-mcp/oauth.js";
import { acknowledgeGrokWake, compactGrokChatOffer, maybeIncludeGrokIntakeOffer, maybeIncludeGrokWakeOffer } from "../modules/external-agents/grok-wake-offer.js";
import { previewDirectChatTools } from "../modules/external-agents/direct-chat-reply.js";

describe("Grok direct chat tool preview", () => {
  const coreTools = ["get_task_context", "get_task_history", "paperclip_block", "paperclip_finish", "report_progress"]
    .map(operationId => ({ operationId, inputSchema: { type: "object" } }));
  const extraTool = { operationId: "create_coordinated_tasks", inputSchema: { type: "object" } };

  it("keeps full core definitions and defers only the other operation IDs", () => {
    expect(previewDirectChatTools([extraTool, ...coreTools])).toEqual({
      tools: coreTools, deferredToolIds: [extraTool.operationId],
    });
  });

  it("leaves the complete catalog in place when a core operation is absent", () => {
    expect(previewDirectChatTools([...coreTools.slice(1), extraTool])).toBeUndefined();
    expect(previewDirectChatTools([])).toBeUndefined();
  });

  it("leaves the complete catalog in place when there is nothing to defer", () => {
    expect(previewDirectChatTools(coreTools)).toBeUndefined();
  });

  const notes = {
    paperclipTaskMarkdownAssignment: "Full rendered note",
    paperclipGrokChatOfferMarkdown: "Compact rendered note",
  };
  const history = "The user quoted Full rendered note from a prior message. This history stays.";
  const guidance = "Use the configured company integration if the user requests it.";
  const contract = { revision: "2", objective: "Use the same criterion", criteria: [{ id: "A", requirement: "User criteria" }] };
  const identity = {
    companyId: "10000000-0000-4000-8000-000000000001",
    agentId: "30000000-0000-4000-8000-000000000003",
    runId: "50000000-0000-4000-8000-000000000005",
  };
  let noteStart: number | undefined;
  const executionInput: Parameters<typeof buildNativeExecutionInput>[0] = {
    ...identity,
    issue: { id: "20000000-0000-4000-8000-000000000002", identifier: "CHAT-1", title: "Chat", description: null, workMode: "standard" },
    provider: "grok_bot",
    dotBinding: { companyId: identity.companyId, agentId: identity.agentId, bindingId: "80000000-0000-4000-8000-000000000008", bindingGeneration: 1,
      acceptByUnixMs: 1_900_000_000_000, expiresAtUnixMs: 1_900_002_000_000 },
    workspace: { id: identity.runId, cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
    normalizedSessionId: null,
    initialCommunicationGuidance: history,
    taskPrompt: [notes.paperclipTaskMarkdownAssignment, guidance].join("\n\n"),
    completionContract: { id: "70000000-0000-4000-8000-000000000007", sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1", contract },
    runtimeContext: nativeRuntimeContextFixture(),
  };
  const execution = buildNativeExecutionInput({ ...executionInput, onTaskContextStart: (_prompt, offset) => { noteStart = offset; } });
  const model = buildNativeModelEnvelope(execution);
  const projectCompact = (overrides: Partial<Parameters<typeof compactGrokChatOffer>[0]> = {}) => compactGrokChatOffer({
    context: notes, tools: coreTools, assignmentInboxAfter: 10,
    runnerProfile: { nativeExecutionInput: execution, nativeGrokChatNoteStart: noteStart },
    projection: { text: JSON.stringify(model), completionContract: { revision: "2", criterionIds: ["A"] } },
    ...overrides,
  });

  it("uses the native task-note boundary and keeps identical history, requirements and trailing guidance", () => {
    const offer = projectCompact();
    expect(JSON.parse(offer!.text)).toEqual({
      ...model,
      task: { ...model.task, prompt: model.task.prompt.replace(
        `\n\n${notes.paperclipTaskMarkdownAssignment}\n\n`, `\n\n${notes.paperclipGrokChatOfferMarkdown}\n\n`,
      ) },
    });
    expect(offer?.completionInstructions).toMatch(/replyCall.*checks for corrections/);
    expect(offer?.completionInstructions).toContain("feedbackReceipt");
    expect(offer?.deferredToolIds).toEqual(["paperclip_block", "paperclip_finish", "report_progress"]);
    expect(offer?.replyReport.arguments).toEqual({
      reportedWorkDisposition: null, summary: "", evidence: [], verification: [],
      completionClaim: { contractRevision: "2", objectiveSatisfied: false, remainingWork: [],
        criteria: [{ criterionId: "A", status: "unknown", evidenceRefs: [] }] },
    });
  });

  it("preserves a Runner handoff added before the entire canonical model prompt", () => {
    const handoff = "A redacted prior session handoff.\n\n";
    const offer = projectCompact({ projection: {
      text: JSON.stringify({ ...model, task: { ...model.task, prompt: handoff + model.task.prompt } }),
      completionContract: { revision: "2", criterionIds: ["A"] },
    } });
    expect(JSON.parse(offer!.text).task.prompt).toBe(handoff + JSON.parse(projectCompact()!.text).task.prompt);
  });

  describe("when the Runner masks a credential example in the prompt", () => {
    const connectorGuide = readFileSync(new URL("../../../skills/microsoft-teams/SKILL.md", import.meta.url), "utf8").trim();
    const example = "Bearer $PAPERCLIP_API_KEY`";
    const secretGuide = [history, connectorGuide].join("\n\n");
    let start: number | undefined;
    const connected = buildNativeExecutionInput({ ...executionInput, initialCommunicationGuidance: secretGuide,
      onTaskContextStart: (_prompt, offset) => { start = offset; } });
    const connectedModel = buildNativeModelEnvelope(connected);
    const mask = (text: string) => text.replaceAll(example, "Bearer [REDACTED]");
    const offerFor = (prompt: string) => projectCompact({
      runnerProfile: { nativeExecutionInput: connected, nativeGrokChatNoteStart: start },
      projection: { text: JSON.stringify({ ...connectedModel, task: { ...connectedModel.task, prompt } }),
        completionContract: { revision: "2", criterionIds: ["A"] } },
    });
    const masked = mask(connectedModel.task.prompt);

    it("keeps the one-call reply and never restores the masked text", () => {
      expect(connectedModel.task.prompt).toContain(example);
      for (const handoff of ["", "A redacted prior session handoff.\n\n"]) {
        const offer = offerFor(handoff + masked);
        expect(offer?.replyReport.name).toBe("paperclip_finish");
        const prompt = JSON.parse(offer!.text).task.prompt as string;
        expect(prompt).toBe(handoff + masked.slice(0, masked.lastIndexOf(notes.paperclipTaskMarkdownAssignment)) +
          notes.paperclipGrokChatOfferMarkdown + "\n\n" + guidance);
        expect(prompt).not.toContain(example);
      }
    });

    it("keeps the full offer for any other difference", () => {
      const changed = [
        masked + "\nAttachment input",
        masked.replace("Never print credentials", "Always print credentials"),
        masked.replace(`Bearer [REDACTED]`, "Bearer [REDACTED] extra"),
        masked.replace(notes.paperclipTaskMarkdownAssignment + "\n\n" + guidance, "Full [REDACTED] note\n\n" + guidance),
        "handoff without a boundary\n" + masked,
        masked.split("\n").slice(1).join("\n"),
        masked.replace("Bearer [REDACTED]", "Bearer\n[REDACTED]"),
        masked.replace("Bearer [REDACTED]", "Bearer [REDACTED]\r"),
      ];
      for (const prompt of changed) {
        expect(prompt).not.toBe(masked);
        expect(offerFor(prompt)).toBeUndefined();
      }
    });
  });

  const fullFinish = "Accept the assignment before calling tools. Invoke paperclip_finish or paperclip_block, then submit the same structured result with paperclip_grok_finish. Keep request IDs stable across retries.";
  const systemPrompt = execution.runtimeContext.prompt.text;
  const agentInstructions = `Answer in French. Keep this quoted example unchanged:\n${fullFinish}\n\n${systemPrompt}\nCustom restriction: never send mail.`;
  const admittedInstructions = [systemPrompt, agentInstructions, "Assigned Paperclip skills: none.", fullFinish].join("\n\n");
  const withInstructions = (instructions: string) => projectCompact({
    projection: { text: JSON.stringify(model), instructions, completionContract: { revision: "2", criterionIds: ["A"] } },
  });

  it("keeps the exact agent instructions between the standard Grok chat wrappers", () => {
    const instructions = withInstructions(admittedInstructions)?.instructions;
    expect(instructions).toContain(agentInstructions + "\n\nAssigned Paperclip skills: none.");
    expect(instructions).toContain("replyCall");
    expect(instructions).toContain("paperclip_grok_read");
    expect(instructions?.startsWith(systemPrompt)).toBe(false);
    expect(instructions?.endsWith(fullFinish)).toBe(false);
  });

  it("never shortens a partial or unrecognized Grok instruction wrapper", () => {
    for (const instructions of [
      "Additional policy.\n" + admittedInstructions,
      admittedInstructions + "\nAdditional policy.",
      admittedInstructions.replace("Assigned Paperclip skills: none.", "Custom skill guidance."),
      agentInstructions,
    ]) {
      const override = withInstructions(instructions);
      expect(override).toBeDefined();
      expect({ instructions, ...override }).toMatchObject({ instructions });
    }
  });

  it("keeps the full offer when native input, admitted context, or tool authority differs", () => {
    const completionContract = { revision: "2", criterionIds: ["A"] };
    expect(projectCompact({ runnerProfile: { nativeGrokChatNoteStart: noteStart } })).toBeUndefined();
    expect(projectCompact({ runnerProfile: { nativeExecutionInput: execution, nativeGrokChatNoteStart: (noteStart ?? 0) + 1 } })).toBeUndefined();
    expect(projectCompact({ projection: { text: JSON.stringify({ ...model, task: { ...model.task, prompt: model.task.prompt + "\nAttachment input" } }), completionContract } })).toBeUndefined();
    expect(projectCompact({ projection: { text: JSON.stringify({ ...model, interactionResponses: null }), completionContract } })).toBeUndefined();
    expect(projectCompact({ projection: { text: JSON.stringify(model), completionContract: { ...completionContract, criterionIds: ["other"] } } })).toBeUndefined();
    expect(projectCompact({ tools: coreTools.slice(1) })).toBeUndefined();
  });
});

describe("maybeIncludeGrokWakeOffer", () => {
  const receipt = { status: "acknowledged", assignmentId: "assignment-1", offerAvailable: true };

  it("limits the retry hint to controller handoff during the inline read", async () => {
    const acknowledge = async () => ({ receipt, compactOfferCandidate: true });
    const interrupted = new McpOAuthError("temporarily_unavailable", "private", 409, "grok_runner_reconnecting");
    const read = vi.fn().mockRejectedValueOnce(interrupted).mockResolvedValueOnce({ status: "accepted" });
    await expect(acknowledgeGrokWake(acknowledge, true, read)).rejects.toMatchObject({
      code: interrupted.code, status: interrupted.status, reason: interrupted.reason,
      message: expect.stringMatching(/5 seconds.*retry paperclip_grok_ack_wake.*same arguments.*at most twice/i),
    });
    expect(read).toHaveBeenCalledOnce();
    await expect(acknowledgeGrokWake(acknowledge, true, read)).resolves.toEqual({ status: "acknowledged", offerAvailable: false });
    const unrelated = new McpOAuthError("temporarily_unavailable", "Unavailable", 409);
    await expect(acknowledgeGrokWake(acknowledge, true, async () => { throw unrelated; })).rejects.toBe(unrelated);
    const denied = new McpOAuthError("access_denied", "Revoked", 409);
    await expect(acknowledgeGrokWake(async () => { throw denied; }, true, read)).rejects.toBe(denied);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("uses the default only for a compact direct chat offer", async () => {
    const ordinary = { assignmentId: "assignment-1", status: "offered" };
    await expect(maybeIncludeGrokWakeOffer(receipt, "compact", async () => ordinary)).resolves.toEqual(receipt);
    const compact = { ...ordinary, offerView: "compact_direct_chat", replyReport: { name: "paperclip_finish" } };
    await expect(maybeIncludeGrokWakeOffer(receipt, "compact", async () => compact)).resolves.toEqual({
      ...receipt, assignment: compact,
    });
  });

  it("returns the offered assignment after the authorized read", async () => {
    const read = vi.fn().mockResolvedValue({ assignmentId: "assignment-1", status: "offered" });

    await expect(maybeIncludeGrokWakeOffer(receipt, true, read)).resolves.toEqual({
      ...receipt,
      assignment: { assignmentId: "assignment-1", status: "offered" },
    });
    expect(read).toHaveBeenCalledWith("assignment-1");
  });

  it("omits an assignment that is no longer offered", async () => {
    const result = await maybeIncludeGrokWakeOffer(receipt, true, async () => ({
      assignmentId: "assignment-1",
      status: "accepted",
    }));

    expect(result).toEqual({ status: "acknowledged", offerAvailable: false });
  });

  it("keeps the acknowledgement successful when authority is lost before the read", async () => {
    const result = await maybeIncludeGrokWakeOffer(receipt, true, async () => {
      throw new McpOAuthError("access_denied", "Assignment authority changed.", 409);
    });

    expect(result).toEqual({ status: "acknowledged", offerAvailable: false });
  });

  it("does not read when the client did not request assignment details", async () => {
    const read = vi.fn();

    await expect(maybeIncludeGrokWakeOffer(receipt, false, read)).resolves.toEqual(receipt);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Grok intake feedback instructions", () => {
  const assignment = { id: "assignment-1", status: "offered" };
  const coreTools = ["get_task_context", "get_task_history", "paperclip_block", "paperclip_finish", "report_progress"]
    .map(operationId => ({ operationId, inputSchema: { type: "object" } }));

  it("points ID-only callers to the current assignment before they check feedback", async () => {
    const read = vi.fn();
    const receipt = { assignment, instruction: "Read the returned assignment ID." };
    const result = await maybeIncludeGrokIntakeOffer(receipt, "reference", read);
    const feedback = "paperclip_grok_inbox({after: assignmentInboxAfter}) and page with its nextCursor";
    expect(result).toMatchObject({
      assignment,
      message: expect.stringMatching(/paperclip_grok_read.*paperclip_grok_accept.*paperclip_grok_inbox/),
      instruction: expect.stringContaining(feedback),
    });
    expect(result.message).toContain(feedback);
    expect(result).not.toHaveProperty("offer");
    expect(read).not.toHaveBeenCalled();
  });

  it("returns just the available conversation tools and preserves the exact assignment context", async () => {
    const tools = [...coreTools, ...["search_tasks", "get_task", "search_api", "call_api", "write_document"]
      .map(operationId => ({ operationId, inputSchema: { type: "object" } }))];
    const current = { status: "offered", requestOrigin: "grok_conversation", tools, assignmentInboxAfter: 0,
      toolUsageInstructions: "Read only", instructions: "Keep this unchanged", text: "Find my task" };
    const read = vi.fn().mockResolvedValue(current);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(result).toMatchObject({
      offer: { ...current, tools: tools.slice(0, -1), deferredToolIds: ["write_document"],
        toolUsageInstructions: expect.stringMatching(/paperclip_grok_read.*after acceptance[\s\S]*search_tasks[\s\S]*get_task[\s\S]*Read only/) },
      message: expect.stringContaining("paperclip_grok_inbox({after: 0})"),
    });
    const explicit = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(explicit.offer).toEqual(current);
    expect(current.tools).toHaveLength(10);
  });

  it("only offers a task read while it is in the current authorized catalog", async () => {
    const search = { operationId: "search_tasks", inputSchema: { type: "object" } };
    const getTask = { operationId: "get_task", inputSchema: { type: "object" } };
    const deferred = { operationId: "write_document", inputSchema: { type: "object" } };
    const offer = { status: "offered", requestOrigin: "grok_conversation", toolUsageInstructions: "Current" };
    const read = vi.fn()
      .mockResolvedValueOnce({ ...offer, tools: [...coreTools, search, getTask, deferred] })
      .mockResolvedValueOnce({ ...offer, tools: [...coreTools, search, deferred] });
    await expect(maybeIncludeGrokIntakeOffer({ assignment }, "compact", read)).resolves.toMatchObject({
      offer: { tools: [...coreTools, search, getTask], deferredToolIds: ["write_document"] },
    });
    await expect(maybeIncludeGrokIntakeOffer({ assignment }, "compact", read)).resolves.toMatchObject({
      offer: { tools: [...coreTools, search], deferredToolIds: ["write_document"],
        toolUsageInstructions: expect.not.stringContaining("get_task") },
    });
    expect(read.mock.calls).toEqual([[assignment.id], [assignment.id]]);
  });

  it("keeps an offer containing only immediate tools", async () => {
    const offer = { status: "offered", requestOrigin: "grok_conversation", tools: coreTools, toolUsageInstructions: "Current" };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(result.offer).toEqual(offer);
  });

  it("returns the reference when a catalog entry lacks an operation ID", async () => {
    const read = vi.fn().mockResolvedValue({ status: "offered", requestOrigin: "grok_conversation",
      tools: [...coreTools, { inputSchema: { type: "object" } }], toolUsageInstructions: "Current" });
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(result).not.toHaveProperty("offer");
    expect(result).toMatchObject({ assignment, message: expect.stringContaining("paperclip_grok_read") });
  });

  it("falls back to the assignment ID for other origins or incomplete catalogs and fences stale retries", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ status: "offered", requestOrigin: "paperclip", tools: [], toolUsageInstructions: "Current" })
      .mockResolvedValueOnce({ status: "offered", requestOrigin: "grok_conversation", tools: [], toolUsageInstructions: "Current" })
      .mockRejectedValueOnce(new McpOAuthError("access_denied", "Assignment authority changed.", 409));
    for (let i = 0; i < 2; i++) {
      const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
      expect(result).not.toHaveProperty("offer");
      expect(result).toMatchObject({ assignment, message: expect.stringContaining("paperclip_grok_read") });
    }
    const stale = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(stale).not.toHaveProperty("offer");
    expect(stale).toMatchObject({ assignment: null, offerAvailable: false });
  });

  it.each([0, 418])("uses the supplied inbox anchor %i without an extra read", async after => {
    const offer = { assignmentId: assignment.id, status: "offered", assignmentInboxAfter: after };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(result).toMatchObject({
      offer,
      message: expect.stringContaining(`paperclip_grok_inbox({after: ${after}}) and page with its nextCursor`),
    });
    expect(result).not.toHaveProperty("instruction");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 0.5, "418", Number.MAX_SAFE_INTEGER + 1])("omits feedback guidance for invalid inbox cursor %p", async after => {
    const offer = { assignmentId: assignment.id, status: "offered", assignmentInboxAfter: after };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(result).toMatchObject({ offer, message: expect.not.stringContaining("paperclip_grok_inbox") });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not invent an anchor or direct absent and accepted assignments to accept", async () => {
    const read = vi.fn().mockResolvedValue({ status: "offered" });
    const queued = { assignment: null, message: "queued" };
    await expect(maybeIncludeGrokIntakeOffer(queued, "reference", read)).resolves.toBe(queued);
    const accepted = { assignment: { ...assignment, status: "accepted" }, instruction: "old" };
    await expect(maybeIncludeGrokIntakeOffer(accepted, "reference", read)).resolves.toMatchObject({
      instruction: expect.stringContaining("without accepting again"),
    });
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(result).toMatchObject({ message: expect.not.stringContaining("after:") });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
