import { execFile, type ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";
import { withServerGit } from "@paperclipai/adapter-utils/server-git";
import { withServerGitNetwork } from "@paperclipai/adapter-utils/server-git-network";

const execute = promisify(execFile);

export type ServerGitOptions = Omit<ExecFileOptions, "encoding" | "cwd"> & { cwd?: string; input?: string | Buffer; network?: boolean };

async function start<T extends string | Buffer>(args: string[], options: ExecFileOptions, encoding: "utf8" | "buffer", input: string | Buffer | undefined): Promise<{ stdout: T; stderr: T }> {
  const running = execute("git", args, { ...options, encoding: encoding as BufferEncoding });
  if (input !== undefined) {
    running.child.stdin?.on("error", () => {});
    running.child.stdin?.end(input);
  }
  return await running as unknown as { stdout: T; stderr: T };
}

function runServerGit<T extends string | Buffer>(args: readonly string[], options: ServerGitOptions, encoding: "utf8" | "buffer") {
  const { input, network, env, ...rest } = options;
  const prepare = network ? withServerGitNetwork : withServerGit;
  return prepare({ args, cwd: options.cwd, env }, (prepared, environment) => start<T>(prepared, environment ? { ...rest, env: environment } : rest, encoding, input));
}

export const serverGit = (args: readonly string[], options: ServerGitOptions = {}) => runServerGit<string>(args, options, "utf8");
export const serverGitBytes = (args: readonly string[], options: ServerGitOptions = {}) => runServerGit<Buffer>(args, options, "buffer");
