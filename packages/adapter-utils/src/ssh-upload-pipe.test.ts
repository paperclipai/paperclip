import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("survives early SSH stdin close for tar and bundle uploads, with and without progress", async () => {
  const { stdout } = await promisify(execFile)("python3", [fileURLToPath(new URL("../../../scripts/tests/ssh_upload_pipe.py", import.meta.url))], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" }, timeout: 60_000,
  });
  const result = JSON.parse(stdout);
  expect(result.passed).toBe(8);
  expect(result.total).toBe(8);
  expect(result.cases.every((entry: { unhandledEpipe: boolean }) => !entry.unhandledEpipe)).toBe(true);
}, 60_000);
