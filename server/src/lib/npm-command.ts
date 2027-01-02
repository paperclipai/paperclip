import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface NpmCommand {
  command: string;
  args: string[];
}

export interface NpmCommandEnvironment {
  platform?: NodeJS.Platform;
  execPath?: string;
  searchPath?: string;
}

export function resolveNpmCommand(
  args: string[],
  {
    platform = process.platform,
    execPath = process.execPath,
    searchPath = process.env.PATH ?? "",
  }: NpmCommandEnvironment = {},
): NpmCommand {
  if (platform !== "win32") return { command: "npm", args };

  const directories = searchPath
    .split(path.delimiter)
    .filter((directory) => directory !== "" && existsSync(path.join(directory, "npm.cmd")));
  const npmCli = [...directories, path.dirname(execPath)]
    .map((directory) => path.join(directory, "node_modules", "npm", "bin", "npm-cli.js"))
    .find((candidate) => existsSync(candidate));
  if (!npmCli) {
    throw new Error("npm was not found. Install Node.js with npm, and make sure that npm is on PATH.");
  }
  return { command: execPath, args: [npmCli, ...args] };
}

export async function runNpm(args: string[], options: { cwd?: string; timeout?: number }) {
  const npm = resolveNpmCommand(args);
  return execFileAsync(npm.command, npm.args, options);
}
