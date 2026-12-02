import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../../skills/codex-cloud/scripts/codex-cloud.sh", import.meta.url));

function run(args, env = {}) {
  return spawnSync("bash", [helper, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
}

test("rejects invalid commands and arity", () => {
  for (const args of [[], ["oops"], ["start"], ["start", ""], ["wait"], ["wait", "--help"], ["diff", "task", "extra"], ["list", "extra"]]) {
    const result = run(args, { CODEX_CLOUD_ENV_ID: "env-test" });
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /^Usage:/);
  }
  const missing = run(["start", "/missing/spec.md"], { CODEX_CLOUD_ENV_ID: "env-test" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Expected a readable, nonempty spec file/);
});

test("reports an unset environment on one line", () => {
  for (const args of [["start", "spec.md"], ["wait", "task"], ["diff", "task"], ["list"]]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "The Codex Cloud environment is not set up yet.\n");
  }
});

test("submits a spec verbatim, polls pending status, and forwards diff and list", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-cloud-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: `${dir}:${process.env.PATH}`, CODEX_CLOUD_ENV_ID: "env-test", TEST_DIR: dir };
  const spec = path.join(dir, "spec with spaces.md");
  writeFileSync(spec, "-- Outcome\n\nKeep the trailing newline.\n");
  writeFileSync(path.join(dir, "codex"), `#!/usr/bin/env bash
set -eu
case "$*" in
  "cloud exec --env env-test -- -")
    cmp - "$TEST_DIR/spec with spaces.md"
    printf 'https://chatgpt.com/codex/tasks/task_test\\n'
    ;;
  "cloud status task_test")
    if [[ -f "$TEST_DIR/slept" ]]; then
      printf '[READY] Test task\\n'
    else
      printf '[PENDING] Test task\\n'
      exit 1
    fi
    ;;
  "cloud status task_failed") printf '[ERROR] Failed task\\n'; exit 1 ;;
  "cloud diff task_test") printf 'test diff\\n' ;;
  "cloud list --env env-test") printf 'test list\\n' ;;
  *) exit 3 ;;
esac
`, { mode: 0o755 });
  writeFileSync(path.join(dir, "sleep"), `#!/usr/bin/env bash
[[ "$1" == 60 ]] || exit 4
touch "$TEST_DIR/slept"
`, { mode: 0o755 });
  for (const [args, status, stdout] of [
    [["start", spec], 0, "task_test\n"],
    [["wait", "task_test"], 0, "[READY] Test task\n"],
    [["wait", "task_failed"], 1, "[ERROR] Failed task\n"],
    [["diff", "task_test"], 0, "test diff\n"],
    [["list"], 0, "test list\n"],
  ]) {
    const result = run(args, env);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, stdout);
  }
});
