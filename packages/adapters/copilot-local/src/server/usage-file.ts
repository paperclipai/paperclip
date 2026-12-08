import fs from "node:fs/promises";
import path from "node:path";
import {
  adapterExecutionTargetIsRemote,
  runAdapterExecutionTargetShellCommand,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";

export interface CopilotUsageFile {
  path: string;
  read(): Promise<string | null>;
  remove(): Promise<void>;
}

export interface CopilotUsageFileInput {
  runId: string;
  attempt: number;
  target: AdapterExecutionTarget | null | undefined;
  localDir: string;
  remoteDir: string;
  remoteCwd: string;
}

const REMOTE_SHELL_TIMEOUT_SEC = 15;

function createLocalUsageFile(dir: string, attempt: number): CopilotUsageFile {
  const file = path.join(dir, `usage-${attempt}.json`);
  return {
    path: file,
    read: () => fs.readFile(file, "utf8").catch(() => null),
    remove: () => fs.rm(file, { force: true }).catch(() => undefined),
  };
}

function createRemoteUsageFile(input: CopilotUsageFileInput): CopilotUsageFile {
  const file = path.posix.join(input.remoteDir, `copilot-usage-${input.runId}-${input.attempt}.json`);
  const quoted = shellQuote(file);
  const run = (command: string) =>
    runAdapterExecutionTargetShellCommand(input.runId, input.target, command, {
      cwd: input.remoteCwd,
      env: {},
      timeoutSec: REMOTE_SHELL_TIMEOUT_SEC,
      onLog: async () => {},
    });
  return {
    path: file,
    read: async () => {
      try {
        const result = await run(`cat ${quoted}`);
        return result.exitCode === 0 && !result.timedOut && result.stdout.trim() ? result.stdout : null;
      } catch {
        return null;
      }
    },
    remove: async () => {
      try {
        await run(`rm -f -- ${quoted}`);
      } catch {}
    },
  };
}

export function createCopilotUsageFile(input: CopilotUsageFileInput): CopilotUsageFile {
  return adapterExecutionTargetIsRemote(input.target)
    ? createRemoteUsageFile(input)
    : createLocalUsageFile(input.localDir, input.attempt);
}
