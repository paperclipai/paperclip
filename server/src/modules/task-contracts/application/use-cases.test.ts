import { describe, expect, it } from "vitest";
import type { CompletionReceipt, TaskContract, UpsertTaskContract } from "@paperclipai/shared";
import type { ObservedFacts } from "../domain/policy.js";
import type { ActorRef, ApplyReviewInput, EvidenceReader, InsertReceiptInput, TaskContractStore } from "./ports.js";
import {
  createCheckCompletion,
  createGetContractView,
  createReviewReceipt,
  createSubmitReceipt,
  createUpsertContract,
  TaskContractApplicationError,
} from "./use-cases.js";

const COMPANY = "company-1";
const ISSUE = "issue-1";
const NOW = new Date("2026-12-01T12:00:00Z");
const clock = { now: () => NOW };
const ownerAgent: ActorRef = { agentId: "owner", userId: null, runId: "run-1" };
const reviewerUser: ActorRef = { agentId: null, userId: "reviewer", runId: null };

class MemoryStore implements TaskContractStore {
  contracts = new Map<string, TaskContract>();
  receipts: CompletionReceipt[] = [];
  satisfied: Array<{ contractId: string; revision: number }> = [];
  private seq = 0;

  async findContract(companyId: string, issueId: string) {
    const c = this.contracts.get(issueId);
    return c && c.companyId === companyId ? c : null;
  }
  async upsertContract(companyId: string, issueId: string, input: UpsertTaskContract, actor: ActorRef) {
    const existing = await this.findContract(companyId, issueId);
    const contract: TaskContract = {
      id: existing?.id ?? `contract-${++this.seq}`,
      companyId,
      issueId,
      ownerAgentId: input.ownerAgentId ?? actor.agentId,
      ownerUserId: input.ownerUserId ?? null,
      definitionOfDone: input.definitionOfDone,
      acceptanceCheck: input.acceptanceCheck,
      deadlineAt: input.deadlineAt,
      retryAllowance: input.retryAllowance ?? 2,
      retriesUsed: existing?.retriesUsed ?? 0,
      revision: existing ? existing.revision + 1 : 1,
      status: "open",
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    };
    this.contracts.set(issueId, contract);
    return { contract, created: !existing };
  }
  async findLatestReceipt(companyId: string, issueId: string) {
    return [...this.receipts].reverse().find((r) => r.companyId === companyId && r.issueId === issueId) ?? null;
  }
  async findReceipt(companyId: string, receiptId: string) {
    return this.receipts.find((r) => r.companyId === companyId && r.id === receiptId) ?? null;
  }
  async insertReceipt(companyId: string, input: InsertReceiptInput) {
    const receipt: CompletionReceipt = {
      id: `receipt-${++this.seq}`,
      companyId,
      issueId: input.issueId,
      contractId: input.contractId,
      contractRevision: input.contractRevision,
      status: input.status,
      reasons: input.reasons,
      submission: input.submission,
      evidence: input.evidence,
      submittedByAgentId: input.submittedBy.agentId,
      submittedByUserId: input.submittedBy.userId,
      submittedByRunId: input.submittedBy.runId,
      reviewedByAgentId: null,
      reviewedByUserId: null,
      reviewedAt: null,
      checkedAt: input.checkedAt.toISOString(),
      createdAt: input.checkedAt.toISOString(),
    };
    this.receipts.push(receipt);
    return receipt;
  }
  async applyReview(companyId: string, input: ApplyReviewInput) {
    const receipt = await this.findReceipt(companyId, input.receiptId);
    if (!receipt || receipt.status !== "pending_review") return null;
    Object.assign(receipt, {
      status: input.status,
      reasons: input.reasons,
      evidence: input.evidence,
      reviewedByAgentId: input.reviewer.agentId,
      reviewedByUserId: input.reviewer.userId,
      reviewedAt: input.reviewedAt.toISOString(),
    });
    return receipt;
  }
  async markSatisfied(_companyId: string, contractId: string, revision: number) {
    this.satisfied.push({ contractId, revision });
  }
}

function evidenceOf(facts: ObservedFacts): EvidenceReader {
  return { readFacts: async () => facts };
}

const docContract: UpsertTaskContract = {
  definitionOfDone: "Write the launch report",
  acceptanceCheck: { kind: "document", documentKey: "report", minLength: 100 },
  deadlineAt: "2026-12-02T12:00:00Z",
  retryAllowance: 2,
} as UpsertTaskContract;

async function setup(contract: UpsertTaskContract = docContract) {
  const store = new MemoryStore();
  await createUpsertContract({ store, clock })(COMPANY, ISSUE, contract, ownerAgent);
  return store;
}

describe("task contract use cases", () => {
  it("refuses a deadline that has already passed", async () => {
    const store = new MemoryStore();
    const upsert = createUpsertContract({ store, clock });
    await expect(upsert(COMPANY, ISSUE, { ...docContract, deadlineAt: "2026-12-01T11:00:00Z" }, ownerAgent)).rejects.toMatchObject({
      code: "deadline_in_past",
    });
    expect(store.contracts.size).toBe(0);
  });

  it("lets a task without a contract be completed as before", async () => {
    const gate = await createCheckCompletion({ store: new MemoryStore() })(COMPANY, ISSUE, { kind: "agent" });
    expect(gate).toEqual({ allowed: true, override: false });
  });

  it("blocks an agent from done until a receipt is verified from observed facts", async () => {
    const store = await setup();
    const check = createCheckCompletion({ store });
    expect(await check(COMPANY, ISSUE, { kind: "agent" })).toMatchObject({ allowed: false, code: "completion_receipt_required" });

    const short = await createSubmitReceipt({ store, clock, evidence: evidenceOf({ document: { key: "report", length: 10 } }) })(
      COMPANY,
      ISSUE,
      {},
      ownerAgent,
    );
    expect(short).toMatchObject({ status: "rejected", reasons: ["document_too_short"], submittedByRunId: "run-1" });
    expect(await check(COMPANY, ISSUE, { kind: "agent" })).toMatchObject({ code: "completion_receipt_unverified" });
    expect(store.satisfied).toEqual([]);

    await createSubmitReceipt({ store, clock, evidence: evidenceOf({ document: { key: "report", length: 400 } }) })(COMPANY, ISSUE, {}, ownerAgent);
    expect(await check(COMPANY, ISSUE, { kind: "agent" })).toEqual({ allowed: true, override: false });
    expect(store.satisfied).toEqual([{ contractId: "contract-1", revision: 1 }]);
    expect((await createGetContractView({ store })(COMPANY, ISSUE)).completable).toBe(true);
  });

  it("treats a receipt for an older contract revision as stale", async () => {
    const store = await setup();
    await createSubmitReceipt({ store, clock, evidence: evidenceOf({ document: { key: "report", length: 400 } }) })(COMPANY, ISSUE, {}, ownerAgent);
    await createUpsertContract({ store, clock })(COMPANY, ISSUE, { ...docContract, definitionOfDone: "Longer report" }, ownerAgent);
    expect(await createCheckCompletion({ store })(COMPANY, ISSUE, { kind: "agent" })).toMatchObject({ code: "completion_receipt_stale" });
    expect(await createCheckCompletion({ store })(COMPANY, ISSUE, { kind: "board" })).toEqual({ allowed: true, override: true });
  });

  it("does not read another company's contract", async () => {
    const store = await setup();
    const submit = createSubmitReceipt({ store, clock, evidence: evidenceOf({}) });
    await expect(submit("company-2", ISSUE, {}, ownerAgent)).rejects.toMatchObject({ code: "contract_not_found" });
  });

  it("needs an independent reviewer and accepts only one decision", async () => {
    const store = await setup({
      ...docContract,
      acceptanceCheck: { kind: "reviewer", reviewerUserId: "reviewer" },
    } as UpsertTaskContract);
    const pending = await createSubmitReceipt({ store, clock, evidence: evidenceOf({}) })(COMPANY, ISSUE, {}, ownerAgent);
    expect(pending.status).toBe("pending_review");

    const review = createReviewReceipt({ store, clock });
    await expect(review(COMPANY, ISSUE, pending.id, { decision: "approve" }, ownerAgent)).rejects.toBeInstanceOf(
      TaskContractApplicationError,
    );

    const approved = await review(COMPANY, ISSUE, pending.id, { decision: "approve" }, reviewerUser);
    expect(approved).toMatchObject({ status: "verified", reviewedByUserId: "reviewer" });
    expect(store.satisfied).toHaveLength(1);

    await expect(review(COMPANY, ISSUE, pending.id, { decision: "reject" }, reviewerUser)).rejects.toMatchObject({
      code: "receipt_not_pending",
    });
  });

  it("refuses a review of a receipt from a different task", async () => {
    const store = await setup({ ...docContract, acceptanceCheck: { kind: "reviewer" } } as UpsertTaskContract);
    const pending = await createSubmitReceipt({ store, clock, evidence: evidenceOf({}) })(COMPANY, ISSUE, {}, ownerAgent);
    pending.issueId = "issue-other";
    await expect(createReviewReceipt({ store, clock })(COMPANY, ISSUE, pending.id, { decision: "approve" }, reviewerUser)).rejects.toMatchObject({
      code: "receipt_not_found",
    });
  });
});
