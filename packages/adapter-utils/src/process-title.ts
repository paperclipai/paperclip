import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type NamedProviderCommand = { command: string; args: string[] };

export function providerProcessTitle(command: string): string {
  const name = path.basename(command).replace(/\.(exe|cmd|js|cjs|mjs)$/i, "").replace(/-agent-acp$/, "-acp");
  return `ppc-${name}`;
}

function resolveExecutable(command: string, searchPath: string | undefined): string | null {
  const candidates = command.includes("/")
    ? [path.resolve(command)]
    : (searchPath ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

function readNodeShebang(file: string): string[] | null {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(256);
    const bytes = fs.readSync(fd, head, 0, head.length, 0);
    const firstLine = head.subarray(0, bytes).toString("utf8").split("\n")[0] ?? "";
    if (!firstLine.startsWith("#!")) return null;
    let tokens = firstLine.slice(2).trim().split(/\s+/);
    if (path.basename(tokens[0] ?? "") === "env") tokens = tokens.slice(tokens[1] === "-S" ? 2 : 1);
    return path.basename(tokens[0] ?? "") === "node" ? tokens : null;
  } finally {
    fs.closeSync(fd);
  }
}

function linkUnderTitle(executable: string, title: string): string {
  const digest = createHash("sha256").update(executable).digest("hex").slice(0, 16);
  const dir = path.join(os.tmpdir(), `paperclip-process-names-${process.getuid?.() ?? "user"}`, digest);
  const link = path.join(dir, title);
  let current: string | null;
  try {
    current = fs.readlinkSync(link);
  } catch {
    current = null;
  }
  if (current === executable) return link;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${link}.${process.pid}.tmp`;
  fs.rmSync(temporary, { force: true });
  fs.symlinkSync(executable, temporary);
  fs.renameSync(temporary, link);
  return link;
}

export function namedLocalProviderExecutable(
  command: string,
  env: Record<string, string | undefined> | undefined,
): string {
  if (process.platform !== "linux") return command;
  try {
    const executable = resolveExecutable(command, env?.PATH ?? process.env.PATH);
    if (!executable || readNodeShebang(executable)) return command;
    return linkUnderTitle(executable, providerProcessTitle(command));
  } catch {
    return command;
  }
}

export function nameLocalProviderShellCommand(
  commandLine: string,
  env: Record<string, string | undefined> | undefined,
): string {
  const parts = commandLine.trim().split(/\s+/);
  if (!parts[0] || parts.some((part) => !/^[\w./@:=+,-]+$/.test(part))) return commandLine;
  const named = nameLocalProviderCommand(parts[0], parts.slice(1), env);
  if (named.command === parts[0]) return commandLine;
  return [named.command, ...named.args].map((part) => JSON.stringify(part)).join(" ");
}

export function nameLocalProviderCommand(
  command: string,
  args: string[],
  env: Record<string, string | undefined> | undefined,
): NamedProviderCommand {
  if (process.platform !== "linux") return { command, args };
  try {
    const searchPath = env?.PATH ?? process.env.PATH;
    const executable = resolveExecutable(command, searchPath);
    if (!executable) return { command, args };
    const title = providerProcessTitle(command);
    const shebang = readNodeShebang(executable);
    if (!shebang) return { command: linkUnderTitle(executable, title), args };
    const [interpreter, ...interpreterArgs] = shebang;
    const node = resolveExecutable(interpreter!, searchPath);
    if (!node) return { command, args };
    const preload = `data:text/javascript,${encodeURIComponent(`process.title=${JSON.stringify(title)}`)}`;
    return { command: node, args: [...interpreterArgs, "--import", preload, executable, ...args] };
  } catch {
    return { command, args };
  }
}
