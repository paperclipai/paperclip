import { buildLocalProcessSandboxSpawnTarget, LocalProcessSandboxConfigurationError } from "@paperclipai/adapter-utils/local-process-sandbox";
import { expect, it } from "vitest";
import { classifyContinuationFailure } from "./recovery/service.js";

it.runIf(process.platform === "linux")("does not continue a run rejected for an unsynchronized writable sandbox path", async () => {
  const error = await buildLocalProcessSandboxSpawnTarget({
    executable: process.execPath, args: [], cwd: "/workspace",
    options: { workspaceDir: "/workspace", filesystemScope: "workspace", extraPaths: [{ path: "/outside", access: "rw" }] },
  }).catch(error => error);
  expect(error).toBeInstanceOf(LocalProcessSandboxConfigurationError);
  expect(classifyContinuationFailure({ errorCode: error.code, resultJson: null } as never))
    .toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
});
