import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";

// The Codex ACP patch backports codex-acp 2.18.0's PromptTokenUsage: a prompt
// response reports every model call of its turn, not only the last one.
const require = createRequire(import.meta.url);
const source = readFileSync(require.resolve("@agentclientprotocol/codex-acp"), "utf8");

function slice(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `installed Codex ACP must contain the prompt usage patch (${start.trim()})`);
  return source.slice(from, to);
}

const helpers = slice("function toTokenCount(usage) {", "\n// node_modules/diff/libesm/util/string.js");
const trackerMethods = slice("  threadTokenUsage(threadId) {", "\n  createUsageUpdate(params) {");
const notificationMethod = slice(
  "  async handleNotification(notification) {\n    if (notification.method === \"item/started\"",
  "\n  async flushPendingPlanUpdates() {",
);
const responseMethods = slice("  cancelledPromptResponse(sessionState) {", "\n  async runWithProcessCheck(");

const SESSION = "thread-root";

function createSession({ threadHasHistory, history = null }) {
  const { PromptTokenUsage, handler } = runInNewContext(
    `${helpers}\n({ PromptTokenUsage, handler: new (class {\n${trackerMethods}\n${notificationMethod}\n${responseMethods}\n})() })`,
    {},
  );
  const sessionState = {
    sessionId: SESSION,
    currentModelId: "gpt-test[high]",
    lastTokenUsage: null,
    totalTokenUsage: null,
    threadHasHistory,
    tokenUsageByThread: new Map(),
    promptTokenUsage: null,
    modelContextWindow: null,
  };
  Object.assign(handler, {
    sessionState,
    flushPendingErrors: async () => {},
    session: { update: async () => {} },
    createUpdateEvent: async (notification) => {
      if (notification.method === "thread/tokenUsage/updated") handler.handleTokenUsageUpdated(notification.params);
      return null;
    },
  });
  // Codex reports cumulative input tokens including cached ones, like the app-server protocol.
  const total = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, ...history };
  let lastRaw = null;
  const usageNotification = (threadId, last, sum) => ({
    method: "thread/tokenUsage/updated",
    params: { threadId, turnId: "turn", tokenUsage: { last, total: { ...sum }, modelContextWindow: 200_000 } },
  });
  return {
    sessionState,
    startPrompt() {
      sessionState.promptTokenUsage = null;
      sessionState.promptTokenUsage = new PromptTokenUsage();
    },
    async modelCall({ input, cached, output, reasoning = 0 }, threadId = SESSION) {
      await handler.handleNotification({ method: "item/started", params: { threadId, item: { type: "agentMessage" } } });
      const last = { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning };
      for (const key of Object.keys(total)) total[key] += last[key];
      lastRaw = last;
      await handler.handleNotification(usageNotification(threadId, last, total));
    },
    async replay(sum) {
      await handler.handleNotification(usageNotification(SESSION, { ...sum }, sum));
    },
    async repeatLastReport() {
      await handler.handleNotification(usageNotification(SESSION, lastRaw, total));
    },
    promptUsage() {
      return handler.buildPromptUsage(sessionState.promptTokenUsage?.usage() ?? null);
    },
    quotaTokenCount() {
      return handler.buildQuotaMeta(sessionState).quota.token_count;
    },
    cancelledResponse() {
      return handler.cancelledPromptResponse(sessionState);
    },
    failureResponse() {
      return handler.terminalFailurePromptResponse(sessionState, { getTerminalSessionFailureMeta: () => ({ failure: "provider" }) }, "turn");
    },
  };
}

test("a prompt reports the sum of all of its model calls", async () => {
  const session = createSession({ threadHasHistory: false });
  session.startPrompt();
  await session.modelCall({ input: 10_000, cached: 8_000, output: 100, reasoning: 40 });
  await session.modelCall({ input: 12_000, cached: 11_000, output: 200, reasoning: 0 });
  await session.modelCall({ input: 13_000, cached: 12_500, output: 300, reasoning: 60 });
  assert.deepEqual({ ...session.promptUsage() }, {
    totalTokens: 35_600,
    inputTokens: 3_500,
    cachedReadTokens: 31_500,
    outputTokens: 600,
    thoughtTokens: 100,
  });
  assert.equal(session.quotaTokenCount().totalTokens, 35_600);
  assert.deepEqual({ ...session.sessionState.lastTokenUsage }, {
    totalTokens: 13_300, inputTokens: 500, cachedInputTokens: 12_500, outputTokens: 300, reasoningOutputTokens: 60,
  });
});

test("a later prompt in the same process reports only its own calls", async () => {
  const session = createSession({ threadHasHistory: false });
  session.startPrompt();
  await session.modelCall({ input: 10_000, cached: 0, output: 100 });
  session.startPrompt();
  await session.modelCall({ input: 20_000, cached: 15_000, output: 200 });
  await session.modelCall({ input: 21_000, cached: 20_000, output: 300 });
  assert.deepEqual({ ...session.promptUsage() }, {
    totalTokens: 41_500, inputTokens: 6_000, cachedReadTokens: 35_000, outputTokens: 500, thoughtTokens: 0,
  });
});

test("a resumed thread does not count its replayed history", async () => {
  const session = createSession({ threadHasHistory: true });
  // Earlier turns of the thread, replayed before this process saw model output.
  await session.replay({ totalTokens: 900_000, inputTokens: 880_000, cachedInputTokens: 800_000, outputTokens: 20_000, reasoningOutputTokens: 5_000 });
  session.startPrompt();
  await session.modelCall({ input: 30_000, cached: 25_000, output: 400 });
  await session.modelCall({ input: 31_000, cached: 30_000, output: 500 });
  const usage = session.promptUsage();
  assert.equal(usage.totalTokens, 61_900);
  assert.equal(usage.cachedReadTokens, 55_000);
  assert.equal(usage.inputTokens, 6_000);
});

test("a resumed thread without a replay sums the calls it observed", async () => {
  // Codex's first total already contains the thread's earlier turns.
  const history = { totalTokens: 509_000, inputTokens: 500_000, cachedInputTokens: 400_000, outputTokens: 9_000, reasoningOutputTokens: 1_000 };
  const session = createSession({ threadHasHistory: true, history });
  session.startPrompt();
  assert.equal(session.promptUsage(), null, "a prompt without usage reports none");
  await session.modelCall({ input: 40_000, cached: 35_000, output: 600 });
  await session.modelCall({ input: 41_000, cached: 40_000, output: 700 });
  const usage = session.promptUsage();
  assert.equal(usage.totalTokens, 82_300, "history in the first total must not be counted");
  assert.equal(usage.inputTokens, 6_000);
  assert.equal(usage.cachedReadTokens, 75_000);
  assert.equal(usage.outputTokens, 1_300);
});

test("a repeated usage report is not counted twice", async () => {
  const session = createSession({ threadHasHistory: false });
  session.startPrompt();
  await session.modelCall({ input: 10_000, cached: 5_000, output: 100 });
  await session.repeatLastReport();
  await session.modelCall({ input: 11_000, cached: 10_000, output: 200 });
  await session.repeatLastReport();
  assert.equal(session.promptUsage().totalTokens, 21_300);
});

test("subagent threads do not feed the root prompt", async () => {
  const session = createSession({ threadHasHistory: false });
  session.startPrompt();
  await session.modelCall({ input: 10_000, cached: 0, output: 100 });
  await session.modelCall({ input: 99_000, cached: 0, output: 900 }, "thread-child");
  assert.equal(session.promptUsage().totalTokens, 10_100);
});

test("cancelled and failed prompts report the usage of every call so far", async () => {
  const session = createSession({ threadHasHistory: false });
  session.startPrompt();
  await session.modelCall({ input: 10_000, cached: 8_000, output: 100 });
  await session.modelCall({ input: 12_000, cached: 11_000, output: 200 });
  for (const response of [session.cancelledResponse(), session.failureResponse()]) {
    assert.equal(response.usage.totalTokens, 22_300);
    assert.equal(response.usage.inputTokens, 3_000);
    assert.equal(response._meta.quota.token_count.totalTokens, 22_300);
  }
  assert.equal(session.cancelledResponse().stopReason, "cancelled");
  assert.equal(session.failureResponse()._meta.failure, "provider");
});

test("every prompt response reports the prompt's usage, not the last call", () => {
  assert.doesNotMatch(source, /buildPromptUsage\(sessionState\.lastTokenUsage\)/);
  assert.equal(source.split("usage: this.buildPromptUsage(sessionState.promptTokenUsage?.usage() ?? null)").length - 1, 4);
  assert.match(source, /sessionState\.promptTokenUsage = new PromptTokenUsage\(\);\n\s+pendingTurnStart = this\.createPendingTurnStart\(\);/);
});
