import { promises as fs } from "node:fs";
import { withRepositoryNotices } from "@paperclipai/adapter-utils/server-git";
import { prepareServerRepository } from "@paperclipai/adapter-utils/server-git-repair";
import { hostCommandsRestricted } from "./managed-sandbox-host-floor.js";

export async function prepareTaskRepository(input: { cwd: string; repoUrl: string | null }): Promise<void> {
  if (!await hostCommandsRestricted()) return;
  if (!(await fs.stat(input.cwd).catch(() => null))?.isDirectory()) return;
  await prepareServerRepository({ cwd: input.cwd, repoUrl: input.repoUrl });
}

export async function collectRepositoryNotices<T>(notices: string[], work: () => Promise<T>): Promise<T> {
  return await withRepositoryNotices((message) => { notices.push(message.trim().replace(/^\[paperclip\] /, "")); }, work);
}
