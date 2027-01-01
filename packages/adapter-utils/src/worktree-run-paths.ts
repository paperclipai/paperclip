import { promises as fs } from "node:fs";
import path from "node:path";
import { shellQuote } from "./ssh.js";

const MAX_PATH_BYTES = 4096 + 64;
const MAX_COMMAND_LENGTH = 32 * 1024;
const WORKTREE_PATHS_FAILED = 45;
const WORKTREE_PATHS_FAILED_MESSAGE = "Paperclip could not change the path of a Git worktree for this run. The file or its folder can be read-only. Do not run `git worktree prune` in this run. The run continues.";

type WorktreePaths = {
  localDir: string;
  runDir: string;
  entries: Iterable<[string, { kind: string }]> & { get(relative: string): { kind: string } | undefined };
};

export async function pointWorktreesToRun(input: WorktreePaths & { run: (command: string) => Promise<unknown>; onNotice?: (message: string) => void | Promise<void> }): Promise<void> {
  for (const command of await worktreePathCommands(input)) {
    await input.run(command).catch(async (error: { code?: unknown; exitCode?: unknown }) => {
      if ((error.exitCode ?? error.code) !== WORKTREE_PATHS_FAILED) throw error;
      await input.onNotice?.(`[paperclip] ${WORKTREE_PATHS_FAILED_MESSAGE}\n`);
    });
  }
}

export async function worktreePathCommands(input: WorktreePaths): Promise<string[]> {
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
    const target = pointer.slice("gitdir: ".length);
    const folder = path.relative(root!, path.resolve(root!, path.dirname(relative), target));
    if (!/(^|\/)worktrees\/[^/]+$/.test(folder)) continue;
    const back = `${folder}/gitdir`;
    if (!(await read(back))?.endsWith(`/${relative}`)) continue;
    const write = (name: string, text: string) => `(printf '%s\\n' ${shellQuote(text)} > ${shellQuote(path.posix.join(input.runDir, name))}) 2>/dev/null || failed=${WORKTREE_PATHS_FAILED}; `;
    const own = path.isAbsolute(target) ? write(relative, `gitdir: ${path.posix.relative(path.posix.dirname(`/${relative}`), `/${folder}`)}`) : "";
    const command = `${own}${write(back, path.posix.join(input.runDir, relative))}`;
    const last = commands.at(-1);
    if (last !== undefined && last.length + command.length < MAX_COMMAND_LENGTH) commands[commands.length - 1] = `${last}${command}`;
    else commands.push(`(failed=0; ${command}`);
  }
  return commands.map((command) => `${command}exit "$failed")`);
}
