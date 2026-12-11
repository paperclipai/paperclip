import assert from "node:assert/strict";
import test from "node:test";
import { mergeQueueWorkflowName, prWorkflowName, vitestRetryCount } from "./vitest-retry.mjs";

test("PR and merge-queue workflows share one default retry while honoring explicit overrides", () => {
  for (const workflow of [prWorkflowName, mergeQueueWorkflowName]) {
    assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow }), 1, workflow);
    assert.equal(
      vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "merge_group", GITHUB_WORKFLOW: workflow }),
      1,
      `${workflow} merge_group`,
    );
    assert.equal(
      vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow, PAPERCLIP_VITEST_RETRY: "0" }),
      0,
      `${workflow} explicit zero`,
    );
  }
});

test("post-merge release verification and local runs default to zero retries", () => {
  for (const workflow of ["Release Verify", "Cloud readiness", "Release"]) {
    assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow }), 0, workflow);
  }
  assert.equal(vitestRetryCount({}), 0);
  assert.equal(vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "2" }), 2);
  assert.throws(() => vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "invalid" }), /non-negative integer/);
});
