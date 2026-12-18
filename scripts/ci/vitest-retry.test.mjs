import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  cloudReadinessWorkflowName,
  mergeQueueWorkflowName,
  prWorkflowName,
  vitestRetryCount,
} from "./vitest-retry.mjs";

test("PR, merge-queue, and Cloud readiness workflows share one default retry while honoring explicit overrides", () => {
  for (const workflow of [prWorkflowName, mergeQueueWorkflowName, cloudReadinessWorkflowName]) {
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

test("tagged release verification and local runs default to zero retries", () => {
  for (const workflow of ["Release Verify", "Release"]) {
    assert.equal(vitestRetryCount({ GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: workflow }), 0, workflow);
  }
  assert.equal(vitestRetryCount({}), 0);
  assert.equal(vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "2" }), 2);
  assert.throws(() => vitestRetryCount({ PAPERCLIP_VITEST_RETRY: "invalid" }), /non-negative integer/);
});

test("cloud-readiness.yml enables vitest_retry while release-verify.yml keeps 0 as default for releases", () => {
  const cloudReadiness = readFileSync(new URL("../../.github/retired-workflows/cloud-readiness.yml", import.meta.url), "utf8");
  const releaseVerify = readFileSync(new URL("../../.github/workflows/release-verify.yml", import.meta.url), "utf8");
  assert.match(cloudReadiness, /vitest_retry:\s*\$\{\{\s*vars\.CI_VITEST_RETRY \|\| '1'\s*\}\}/);
  assert.match(releaseVerify, /vitest_retry:[\s\S]*default:\s*"0"/);
  assert.match(releaseVerify, /PAPERCLIP_VITEST_RETRY:\s*\$\{\{\s*inputs\.vitest_retry\s*\}\}/);
});
