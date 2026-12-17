import { promises as fs } from "node:fs";
import path from "node:path";
import { shellQuote } from "./ssh.js";

const MAX_PATH_BYTES = 4096 + 64;
const MAX_COMMAND_LENGTH = 32 * 1024;
export const WORKTREE_PATHS_FAILED = 45;
export const WORKTREE_PATHS_FAILED_MESSAGE = "Paperclip could not change the path of a Git worktree for this run. The file or its folder can be read-only. Do not run `git worktree prune` in this run. The run continues.";

export async function worktreePathCommands(input: {
  localDir: string;
  runDir: string;
  entries: Iterable<[string, { kind: string }]> & { get(relative: string): { kind: string } | undefined };
}): Promise<string[]> {
  let root: string | null = null;
  const read = async (relative: string) => {
    root ??= await fs.realpath(input.localDir);
    if (input.entries.get(relative)?.kind !== "file") return null;
    const file = path.join(root, relative);
    const stat = await fs.lstat(file).catch(() => null);
    return stat?.isFile() && stat.size <= MAX_PATH_BYTES ? (await fs.readFile(file, "utf8")).replace(/[\r\n]+$/, "") : null;
  };
  const commands: string[] = [];
  for (const [relative, { kind }] of input.entries) {
    if (kind !== "file" || relative !== ".git" && !relative.endsWith("/.git")) continue;
    const pointer = await read(relative);
    if (!pointer?.startsWith("gitdir: ")) continue;
    const folder = path.relative(root!, path.resolve(root!, path.dirname(relative), pointer.slice("gitdir: ".length)));
    if (!/(^|\/)worktrees\/[^/]+$/.test(folder)) continue;
    const back = `${folder}/gitdir`;
    if (!(await read(back))?.endsWith(`/${relative}`)) continue;
    const command = `(printf '%s\\n' ${shellQuote(path.posix.join(input.runDir, relative))} > ${shellQuote(path.posix.join(input.runDir, back))}) 2>/dev/null || failed=${WORKTREE_PATHS_FAILED}; `;
    const last = commands.at(-1);
    if (last !== undefined && last.length + command.length < MAX_COMMAND_LENGTH) commands[commands.length - 1] = `${last}${command}`;
    else commands.push(`(failed=0; ${command}`);
  }
  return commands.map((command) => `${command}exit "$failed")`);
}
