import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  copySkillFolderEntry, isWrittenInProject, listSkillFolder, skillImportError, readSkillFolderFile, removeFromSkillFolder, skillFolderInProject, walkSkillFolder,
  writeSkillFolderFile, type SkillFolder,
} from "../services/project-skill-files.js";

const SEQUENCES = Number(process.env.PAPERCLIP_TEST_SEQUENCES ?? 150);
const FIRST_SEED = Number(process.env.PAPERCLIP_TEST_SEED ?? 1000);
const METHODS = ["lstat", "stat", "realpath", "readlink", "open", "readdir", "mkdir", "unlink", "rmdir", "symlink"] as const;
const real = Object.fromEntries([...METHODS, "rename", "rm", "readFile", "writeFile", "mkdtemp"].map((name) =>
  [name, (fs[name as "lstat"] as (...args: unknown[]) => Promise<unknown>).bind(fs)])) as unknown as typeof fs;

function randomFrom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, chance: (share: number) => next() < share, pick: <T>(values: readonly T[]) => values[below(values.length)]! };
}

const within = (folder: string, candidate: string) => candidate === folder || candidate.startsWith(folder === "/" ? "/" : `${folder}/`);
const realOrNull = (target: string) => real.realpath(target).catch(() => null);

describe("skills in random layouts of projects, nested projects and links", () => {
  let parent: string;
  beforeAll(async () => { parent = await real.realpath(await real.mkdtemp(path.join(os.tmpdir(), "project-skill-random-"))); });
  afterAll(async () => { await real.rm(parent, { recursive: true, force: true }); });

  it("allows absent project-root folders but propagates a failed inspection", async () => {
    const directory = path.join(parent, "root-skill");
    await real.mkdir(directory);
    await real.writeFile(path.join(directory, "SKILL.md"), "# Root");
    const folder = await skillFolderInProject(directory, [directory], { links: "none", mustBeKnown: true });
    expect(await listSkillFolder(folder, ["references"])).toEqual(["SKILL.md"]);
    await real.mkdir(path.join(directory, "references"));
    await real.writeFile(path.join(directory, "references/note.md"), "saved note");
    const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
    const probe = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      if (path.basename(String(args[0])) === "references") throw denied;
      return real.lstat(...args);
    }) as typeof fs.lstat);
    try { await expect(listSkillFolder(folder, ["references"])).rejects.toBe(denied); }
    finally { probe.mockRestore(); }
    expect(await listSkillFolder(folder, ["references"])).toEqual(["SKILL.md", "references/note.md"]);
  });

  async function runSequence(seed: number, isTopLevel: boolean) {
    const random = randomFrom(seed);
    const base = path.join(parent, `s${seed}`);
    const shown = (target: string) => isTopLevel ? target.slice(base.length) || "/" : target;
    const folders = [base];
    const links: string[] = [];
    const addFolder = async (folder: string) => {
      await real.mkdir(folder);
      await real.writeFile(path.join(folder, "SKILL.md"), `text of ${folder}/SKILL.md`);
      folders.push(folder);
    };
    await real.mkdir(base);
    for (const name of ["a", "b", "c"]) await addFolder(path.join(base, name));
    for (let count = 8 + random.below(8); count > 0; count -= 1) {
      const folder = path.join(random.pick(folders.slice(1)), `d${count}`);
      if (path.relative(base, folder).split("/").length < 7) await addFolder(folder);
    }
    const link = async (location: string, target: string) => {
      const isRelative = isTopLevel || random.chance(0.6);
      await real.symlink(isRelative ? path.relative(await real.realpath(path.dirname(location)), target) || "." : target, location);
    };
    for (let count = random.below(6); count > 0; count -= 1) {
      const location = path.join(random.chance(0.35) ? base : random.pick(folders), `l${count}`);
      await link(location, random.chance(0.25) && links.length ? random.pick(links) : random.pick(folders));
      links.push(location);
    }
    const somePath = async () => {
      let current = base;
      for (let depth = 1 + random.below(6); depth > 0; depth -= 1) {
        const names = (await real.readdir(current)).filter((name) => /^[a-z]\d*$/.test(name)).sort();
        const linked = names.filter((name) => name.startsWith("l"));
        const name = linked.length && random.chance(0.5) ? random.pick(linked) : names.length ? random.pick(names) : null;
        if (!name || !(await real.stat(path.join(current, name)).catch(() => null))?.isDirectory()) break;
        current = path.join(current, name);
      }
      return current === base ? path.join(base, "a") : current;
    };
    const usesOwnLink = async (root: string) => {
      const folder = await real.realpath(root);
      const follow = async (written: string): Promise<boolean> => {
        let current = "/";
        for (const part of written.split("/").filter(Boolean)) {
          current = path.join(current, part);
          if (!(await real.lstat(current)).isSymbolicLink()) continue;
          if (within(folder, current) || await follow(path.resolve(path.dirname(current), await real.readlink(current)))) return true;
          current = await real.realpath(current);
        }
        return false;
      };
      return follow(root);
    };
    const roots: string[] = [];
    for (let count = 1 + random.below(4); count > 0; count -= 1) {
      const nested = roots.length && random.chance(0.6) ? folders.filter((folder) => folder !== roots[0] && within(roots[0]!, folder)) : [];
      const root = nested.length ? random.pick(nested) : random.chance(0.25) ? await somePath() : random.pick(folders.slice(1));
      roots.push(await usesOwnLink(root) ? await real.realpath(root) : root);
    }
    if (random.chance(0.4)) {
      const location = path.join(base, "l0");
      await link(location, await real.realpath(random.pick(roots)));
      links.push(location);
    }
    let directory = await somePath();
    for (let attempt = 0; attempt < 6 && random.chance(0.85); attempt += 1) {
      const resolved = await realOrNull(directory);
      if (resolved && roots.some((root) => within(root, resolved))) break;
      directory = await somePath();
    }

    const realRoots = [...new Set(await Promise.all(roots.map((root) => real.realpath(root))))];
    const resolvedSkill = await realOrNull(directory);
    const owner = realRoots.filter((root) => resolvedSkill && within(root, resolvedSkill)).sort((x, y) => y.length - x.length)[0] ?? null;
    if (!isTopLevel && !roots.some((root) => within(root, directory))) {
      let current = base;
      let isThroughLink = false;
      for (const part of path.relative(base, directory).split("/")) {
        const at = path.join(current, part);
        if (realRoots.some((root) => within(root, current))) break;
        isThroughLink ||= links.includes(at);
        current = await real.realpath(at);
      }
      if (isThroughLink) expect(await isWrittenInProject(directory, roots), `saved under a link outside the projects: ${JSON.stringify({ seed, directory, roots })}`).toBe(false);
    }
    const changeFrom = random.chance(0.15) ? null : random.pick(realRoots);
    const onPath: string[] = [];
    const changes = async () => {
      let current = base;
      for (const part of path.relative(base, directory).split("/")) {
        current = path.join(current, part);
        const at = path.join(await real.realpath(path.dirname(current)), part);
        onPath.push(at);
        const resolved = await realOrNull(at);
        for (let folder = resolved; folder && folder.length > base.length; folder = path.dirname(folder)) onPath.push(folder);
      }
      const isChangeable = (entry: string) => changeFrom ? entry !== changeFrom && within(changeFrom, entry)
        : links.includes(entry) && !realRoots.some((root) => within(root, entry));
      const usual = [...new Set(onPath)].filter(isChangeable);
      const all = [...folders.slice(1), ...links].filter(isChangeable);
      return usual.length && random.chance(0.8) ? usual : all;
    };
    const candidates = random.chance(0.8) ? await changes() : [];
    const swapped = candidates.length ? random.pick(candidates) : null;
    const target = random.pick(folders.slice(1));
    const swap = async () => {
      if (!swapped) return;
      const folder = await realOrNull(path.dirname(swapped));
      if (!folder) return;
      const relative = path.relative(folder, target) || ".";
      await real.rename(swapped, path.join(parent, `old-${seed}`)).catch(() => {});
      await real.symlink(isTopLevel || seed % 2 ? relative : target, swapped).catch(() => {});
    };
    const isMidway = swapped !== null && random.chance(0.6);
    if (!isMidway) await swap();

    const snapshot = async (top: string) => {
      const entries = new Map<string, string>();
      const visit = async (folder: string) => {
        for (const entry of await real.readdir(folder, { withFileTypes: true })) {
          const at = path.join(folder, entry.name);
          const stat = await real.lstat(at);
          if (entry.isDirectory()) {
            entries.set(at, `folder ${stat.mode}`);
            await visit(at);
          } else entries.set(at, entry.isSymbolicLink() ? `link ${await real.readlink(at)}` : `file ${stat.mode} ${await real.readFile(at, "utf8")}`);
        }
      };
      await visit(top);
      return entries;
    };
    const followedRoots = [...realRoots];
    const isAllowed = (location: string) => (owner !== null && within(owner, location)) || (changeFrom !== null && within(changeFrom, location))
      || (changeFrom === null && followedRoots.some((root) => within(root, location)));

    const before = await snapshot(base);
    const mustBeKnown = random.chance(0.5);
    const linkMode = random.pick(["inside", "none"] as const);
    const action = random.pick(isMidway && process.platform !== "linux" ? ["read", "list", "save"] as const
      : ["read", "list", "save", "write", "write new", "remove", "restore"] as const);
    const swapStep = isMidway ? random.below(90) : -1;
    const backup = path.join(parent, `backup-${seed}`);
    if (action === "restore") {
      await real.mkdir(backup);
      await real.writeFile(path.join(backup, "SKILL.md"), "restored");
    }
    let step = 0;
    let isSwapping = false;
    for (const method of METHODS) {
      vi.spyOn(fs, method).mockImplementation((async (...args: unknown[]) => {
        if (step++ === swapStep && !isSwapping) {
          isSwapping = true;
          await swap();
        }
        const mapped = (value: unknown) => isTopLevel && typeof value === "string" && !value.startsWith("/proc/") && !within(parent, value)
          ? path.join(base, value) : value;
        const positions = method === "symlink" ? [1] : [0];
        const result = await (real[method as "lstat"] as (...values: unknown[]) => Promise<unknown>)(
          ...args.map((value, index) => positions.includes(index) ? mapped(value) : value));
        return method === "realpath" && isTopLevel && within(base, String(result)) ? shown(String(result)) : result;
      }) as never);
    }
    const seen: string[] = [];
    let folder: SkillFolder | null = null;
    let outcome = "";
    let listError: unknown;
    const listedLinks: string[] = [];
    try {
      folder = await skillFolderInProject(shown(directory), roots.map(shown), { links: linkMode, mustBeKnown });
      if (folder.project) {
        if (action === "read") seen.push((await readSkillFolderFile(folder, "SKILL.md")).bytes.toString());
        if (action === "list") {
          const files: string[] = [];
          await listSkillFolder(folder, null).catch(error => { listError = skillImportError(error); });
          // Independently exercise the walker and file reader even when strict
          // publication rejects a link elsewhere in the same skill.
          await walkSkillFolder(folder, "", files, listedLinks);
          for (const file of files) seen.push((await readSkillFolderFile(folder, file)).bytes.toString());
        }
        if (action === "save") await copySkillFolderEntry(folder, "", backup, "save");
        if (action === "restore") await copySkillFolderEntry(folder, "copy", backup, "restore");
        if (action === "write") await writeSkillFolderFile(folder, "SKILL.md", Buffer.from("changed"), 0o600);
        if (action === "write new") await writeSkillFolderFile(folder, "new/deep/file", Buffer.from("changed"), 0o600);
        if (action === "remove") await removeFromSkillFolder(folder, "", { recursive: true, force: true });
      }
      outcome = folder.project ? "used" : "plain";
    } catch (error) {
      outcome = `refused: ${(error as Error).message}`;
    } finally {
      vi.restoreAllMocks();
    }
    const isPlain = isSwapping || await real.realpath(directory).catch(() => directory) === directory;
    if (isMidway && !isSwapping) await swap();
    for (const root of roots) followedRoots.push(await realOrNull(root) ?? root);

    const story = JSON.stringify({ seed, isTopLevel, directory, roots, owner, changeFrom, swapped, target, isMidway, swapStep, action, linkMode, mustBeKnown, outcome }, null, 1);
    if (listError) expect(listError, story).toMatchObject({
      status: 422, details: { code: expect.stringMatching(/^skill_(contains_links|file_outside_project|file_is_link|changed)$/) },
    });
    if (action === "list" && outcome === "used" && !isSwapping) {
      if (listedLinks.length) expect(listError, story).toMatchObject({ details: { code: "skill_contains_links" } });
      else expect(listError, story).toBeUndefined();
    }
    if (action === "save" && await real.lstat(backup).then(() => true, () => false)) {
      for (const value of (await snapshot(backup)).values()) if (value.startsWith("file ")) seen.push(value.slice(value.indexOf("text of ")));
    }
    for (const text of seen) {
      if (text.startsWith("text of ")) expect(isAllowed(text.slice(8)), `read ${text.slice(8)}\n${story}`).toBe(true);
    }
    const after = await snapshot(base);
    const isMoved = (name: string) => isMidway && swapped !== null && within(swapped, name);
    for (const name of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(name) !== after.get(name) && !isMoved(name)) expect(isAllowed(name), `changed ${name}\n${story}`).toBe(true);
    }
    if (outcome === "plain") expect(isPlain, `used without a check although a link leads there\n${story}`).toBe(true);
    const hasLinks = swapped !== null || resolvedSkill !== directory || roots.some((root) => !realRoots.includes(root));
    const isWholeProject = action === "remove" && resolvedSkill === owner;
    if (!hasLinks && owner && !isWholeProject) expect(outcome, `an ordinary skill is refused\n${story}`).toBe("used");
    await real.rm(base, { recursive: true, force: true });
    for (const name of [backup, path.join(parent, `old-${seed}`)]) await real.rm(name, { recursive: true, force: true });
    return { outcome: outcome.split(":")[0]!, isLinkedUse: outcome === "used" && hasLinks };
  }

  it.each([["below an ordinary folder", false], ["at the top of the disk", true]] as const)(
    "never reads, changes or copies anything outside the innermost project, with links %s", async (_place, isTopLevel) => {
      const counts: Record<string, number> = { used: 0, linked: 0, refused: 0, plain: 0 };
      for (let seed = FIRST_SEED; seed < FIRST_SEED + SEQUENCES; seed += 1) {
        const { outcome, isLinkedUse } = await runSequence(seed, isTopLevel);
        counts[outcome]! += 1;
        if (isLinkedUse) counts.linked! += 1;
      }
      if (process.env.PAPERCLIP_TEST_SEQUENCES) console.info(`${SEQUENCES} sequences from seed ${FIRST_SEED}: ${JSON.stringify(counts)}`);
      expect(Math.min(counts.used!, counts.linked!, counts.refused!)).toBeGreaterThan(SEQUENCES / 20);
    }, 600_000);
});
