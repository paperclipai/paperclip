import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { formatRepositorySettings, readRepositorySettingsFile } from "./repository-settings.js";
import { withRepositoryNotices, withServerGit } from "./server-git.js";

const run = promisify(execFile);
const IMAGE_LIST = fileURLToPath(new URL("./test-fixtures/git-2.47.3-settings.txt", import.meta.url));
const NAMES_A_PROGRAM_OR_PLACE = /(command|cmd|program|helper|driver|clean|smudge|process|textconv|path|proxy|editor|pager|hook|askpass|vcs|pack|insteadof|cert|cainfo|key|uri|dir|file|template|worktree|directory|filterto|repackfilter|notesref)$|^pager\./i;
const READ_ONLY_OR_UNUSED = [
  "advice.amWorkDir", "advice.ignoredHook", "advice.updateSparsePath", "advice.addIgnoredFile", "advice.waitingForEditor", "advice.worktreeAddOrphan", "advice.useCoreFSMonitorConfig",
  "alias.example.command", "color.branch.worktree", "column.clean", "diff.example.cachetextconv", "gpg.ssh.allowedSignersFile", "gpg.ssh.revocationFile", "gui.newBranchTemplate", "help.htmlPath", "user.signingKey",
  "blame.ignoreRevsFile", "color.pager", "core.attributesFile", "core.excludesFile", "core.quotePath", "credential.useHttpPath", "diff.orderFile", "format.signatureFile", "status.relativePaths", "core.notesRef", "format.outputDirectory", "safe.directory",
].map((key) => key.toLowerCase());
const SET_BY_THE_ENVIRONMENT: Record<string, string> = {
  "core.askpass": "GIT_ASKPASS", "core.editor": "GIT_EDITOR", "core.pager": "GIT_PAGER", "core.sshcommand": "GIT_SSH_COMMAND", "sequence.editor": "GIT_SEQUENCE_EDITOR", "core.gitproxy": "GIT_ALLOW_PROTOCOL",
};
let home: string;
let repository: string;
let endRestriction: () => void;

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-settings-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  repository = path.join(home, "instances/default/projects/company-a/project/repo");
  await fs.mkdir(repository, { recursive: true });
  await run("git", ["init", "-q", repository]);
  endRestriction = setHostProcessRestriction(() => true);
});
afterEach(async () => {
  endRestriction();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

const lists = [
  ["the Git in the server image (2.47.3)", async () => (await fs.readFile(IMAGE_LIST, "utf8")).split(/\s+/)],
  ["the Git on this machine", async () => [...(await run("git", ["help", "--config"])).stdout.split("\n"), ...(await run("git", ["help", "--config-for-completion"])).stdout.split("\n")]],
] as const;

describe.each(lists)("every setting that %s knows", (_name, read) => {
  it("is ordinary, gets a fixed value, or is removed", async () => {
    const keys = [...new Set((await read()).map((key) => key.trim().replace(/<[^>]+>|\*/g, "example")).filter((key) => /^[A-Za-z][A-Za-z0-9-]*\.(.+\.)?[A-Za-z][A-Za-z0-9-]*$/.test(key)))];
    expect(keys.length).toBeGreaterThan(400);
    const tested = keys.filter((key) => !/^(extensions|include|includeif)\./i.test(key) && !/^core\.(repositoryformatversion|bare|worktree)$/i.test(key));
    const file = path.join(repository, ".git/config");
    const own = (await readRepositorySettingsFile(file))!;
    await fs.writeFile(file, formatRepositorySettings([...own, ...tested.map((key) => ({ key, value: "made-up" }))]));
    const { args, env } = await withRepositoryNotices(() => {}, () => withServerGit({ args: ["-C", repository, "rev-parse", "HEAD"] }, async (given, environment) => ({ args: given, env: environment! })));
    const fixed = new Set(args.filter((_value, index) => args[index - 1] === "-c").map((value) => value.slice(0, value.indexOf("=")).toLowerCase()));
    const kept = (await readRepositorySettingsFile(file))!.map(({ key }) => key.toLowerCase());
    const open = kept.filter((key) => NAMES_A_PROGRAM_OR_PLACE.test(key) && !fixed.has(key) && !fixed.has(key.replace(/^(hook\..+)\.command$/, "$1.enabled")) && env[SET_BY_THE_ENVIRONMENT[key] ?? ""] === undefined && !READ_ONLY_OR_UNUSED.includes(key));
    expect(open).toEqual([]);
    expect(env.GIT_ALLOW_PROTOCOL).toBe("https:http:ssh");
  });
});
