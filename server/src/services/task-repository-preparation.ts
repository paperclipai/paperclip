import { promises as fs } from "node:fs";
import { cleanServerRepositories, say, withRepositoryNotices } from "@paperclipai/adapter-utils/server-git";
import { hostCommandsRestricted } from "./managed-sandbox-host-floor.js";

export async function prepareTaskRepository(input: { cwd: string }): Promise<void> {
  if (!await hostCommandsRestricted()) return;
  if (!(await fs.stat(input.cwd).catch(() => null))?.isDirectory()) return;
  await cleanServerRepositories([input.cwd], { onWait: say });
}

export async function collectRepositoryNotices<T>(notices: string[], work: () => Promise<T>): Promise<T> {
  return await withRepositoryNotices((message) => { notices.push(message.trim().replace(/^\[paperclip\] /, "")); }, work);
}
