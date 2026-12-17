import { promises as fs } from "node:fs";
import path from "node:path";
import { withRepositoryToItself } from "./repository-lock.js";
import { lstat } from "./repository-records.js";
import { readRepositorySettingsFile } from "./repository-settings.js";
import { MAX_SUBMODULES, RepositoryUnreadableError, assertOwnGitFolder, checkServerRepository, findServerRepository, listSubmoduleFolders, say, type ServerRepository } from "./server-git.js";
import { addMissingSettings, moveForGood, rebuildSettings, stopBorrowing } from "./server-git-repair.js";

async function addressOf(parent: ServerRepository, nested: ServerRepository): Promise<string | null> {
  const name = path.relative(path.join(parent.gitFolder, "modules"), nested.gitFolder);
  const settings = await readRepositorySettingsFile(path.join(parent.commonFolder, "config"));
  return settings?.find(({ key }) => key === `submodule.${name}.url`)?.value ?? null;
}

async function findLink(top: string, folder: string): Promise<string | null> {
  let current = top;
  for (const part of path.relative(top, folder).split(path.sep)) {
    current = path.join(current, part);
    if ((await lstat(current))?.isSymbolicLink()) return current;
  }
  return null;
}

async function leaveOut(parent: ServerRepository, entry: string, name: string): Promise<void> {
  const aside = await withRepositoryToItself(parent.commonFolder, async () => {
    await assertOwnGitFolder(parent);
    return await lstat(entry) && await fs.realpath(path.dirname(entry)) === path.dirname(entry) ? await moveForGood(entry) : null;
  }, { onWait: say });
  if (!aside) return;
  console.warn(`Left out the submodule ${name} of ${parent.top}. Its entry ${entry} is in ${aside}.`);
  await say(`[paperclip] Git could not use the submodule ${name}. Paperclip leaves it out. Its files are unchanged, and Paperclip keeps its commits.\n`);
}

const isUsable = (repository: ServerRepository) => checkServerRepository(repository, { onWait: say }).then(() => true, (error: unknown) => {
  if (error instanceof RepositoryUnreadableError) return false;
  throw error;
});

async function prepareSubmodule(parent: ServerRepository, nested: ServerRepository, name: string): Promise<boolean> {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      await checkServerRepository(nested, { onWait: say });
      await addMissingSettings(nested, await addressOf(parent, nested));
      return true;
    } catch (error) {
      if (!(error instanceof RepositoryUnreadableError)) throw error;
      const outcome = error.problem === "settings" ? await rebuildSettings(nested, await addressOf(parent, nested))
        : error.problem === "objects" ? await stopBorrowing(nested) : "needed";
      if (outcome === "needed") break;
      await say(`[paperclip] This was about the submodule ${name}.\n`);
    }
  }
  await leaveOut(parent, path.join(nested.top!, ".git"), name);
  return false;
}

export async function prepareSubmodules(top: ServerRepository): Promise<void> {
  const found = new Map([[top.gitFolder, top]]);
  for (const parent of found.values()) {
    for (const folder of await listSubmoduleFolders(parent)) {
      const actual = await fs.realpath(folder).catch(() => null);
      const nested = actual ? await findServerRepository(actual, top.company) : null;
      if (!nested || nested.top !== actual) continue;
      const name = path.relative(top.top!, folder);
      if (name.startsWith("..")) throw new RepositoryUnreadableError(parent, "folder");
      const link = await findLink(top.top!, folder);
      if (link) {
        if (!await isUsable(nested)) await leaveOut(parent, link, name);
        continue;
      }
      if (found.has(nested.gitFolder)) continue;
      if (found.size >= MAX_SUBMODULES) await leaveOut(parent, path.join(folder, ".git"), name);
      else if (await prepareSubmodule(parent, nested, name)) found.set(nested.gitFolder, nested);
    }
  }
}
