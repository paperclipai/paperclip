import assert from "node:assert/strict";
import test from "node:test";
import { vitestRetryCount } from "./vitest-retry.mjs";

test("merge candidates cannot pass by inheriting a PR retry or an explicit retry override", () => {
  for (const override of [undefined, "0", "2", "invalid"]) {
    assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "merge_group",
      GITHUB_WORKFLOW: "PR", PAPERCLIP_VITEST_RETRY: override }), 0);
  }
});

test("early PR feedback retains its retry while release and local defaults stay clean", () => {
  assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "PR" }), 1);
  assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "Release Verify" }), 0);
  assert.equal(vitestRetryCount({}), 0);
  assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "PR", PAPERCLIP_VITEST_RETRY: "0" }), 0);
  assert.equal(vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "2" }), 2);
  assert.throws(() => vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "invalid" }), /non-negative integer/);
});
