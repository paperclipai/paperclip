import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";
import { describe, expect, it } from "vitest";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HELPER: Record<string, number> = {
  "packages/adapter-utils/src/repository-settings.ts": 1,
  "packages/adapter-utils/src/server-git-network.ts": 1,
  "packages/adapter-utils/src/server-git-repair.ts": 1,
  "packages/adapter-utils/src/server-git.ts": 3,
  "server/src/services/server-git.ts": 1,
};
const USES_HELPER: Record<string, number> = {
  "packages/adapter-utils/src/git-workspace-sync.ts": 2,
  "packages/adapter-utils/src/ssh.ts": 1,
  "packages/adapter-utils/src/workspace-git-stream.ts": 1,
  "server/src/services/git-restore-point.ts": 2,
  "server/src/services/workspace-runtime.ts": 9,
};
const NO_TASK_REPOSITORY: Record<string, number> = {
  "packages/adapter-utils/src/execution-target.ts": 2,
  "packages/adapter-utils/src/sandbox-managed-runtime.ts": 1,
  "packages/paperclip-runner/src/drivers/codex/codex-startup-trust.ts": 2,
  "server/src/instrumentation.ts": 1,
  "server/src/server-info.ts": 3,
  "server/src/services/workspace-git-operation-scheduler.ts": 1,
  "server/src/version.ts": 1,
};
const STARTS_GIT_ITSELF: Record<string, number> = {
  "packages/plugins/plugin-workspace-diff/src/workspace-diff.ts": 5,
  "server/src/services/company-portability.ts": 2,
  "server/src/services/execution-workspace-repositories.ts": 2,
  "server/src/services/execution-workspaces.ts": 1,
  "server/src/services/fresh-workspace-seed.ts": 7,
  "server/src/services/isolated-remote-workspace-source.ts": 2,
  "server/src/services/isolated-repository-rehome.ts": 1,
  "server/src/services/persisted-workspace-source.ts": 3,
  "server/src/services/remote-workspace-files.ts": 1,
  "server/src/services/remote-workspace-migration-git.ts": 2,
  "server/src/services/remote-workspace-readonly-inventory.ts": 1,
  "server/src/services/remote-workspace-snapshot-archive.ts": 1,
  "server/src/services/remote-workspace-transport.ts": 5,
  "server/src/services/repository-object-cache.ts": 4,
  "server/src/services/sandbox-cache-reclaim.ts": 1,
  "server/src/services/skill-source-git-snapshot.ts": 1,
  "server/src/services/workspace-compaction.ts": 1,
};
const MOVED_COMPLETELY = ["git-workspace-restoration.ts", "heartbeat/workspaces.ts", "managed-repository-checkout.ts", "nested-clone-migration.ts", "nested-repository-worktrees.ts"].map((file) => `server/src/services/${file}`);

const listFolders = (folder: string) => readdirSync(path.join(repository, folder), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => `${folder}/${name}/src`);
const roots = ["server/src", "packages/adapter-utils/src", "packages/paperclip-runner/src", ...listFolders("packages/adapters"), ...listFolders("packages/plugins"), ...listFolders("packages/plugins/sandbox-providers")];
const sources = roots.flatMap((root) => {
  try {
    return readdirSync(path.join(repository, root), { recursive: true, encoding: "utf8" }).map((file) => path.posix.join(root, file.split(path.sep).join("/")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}).filter((file) => /\.(ts|tsx|mts|mjs)$/.test(file) && !/(\.test\.|\.d\.ts$|\/__tests__\/|\/vendor\/|\/test-support\/|\/test-fixtures\/)/.test(file));
const read = (file: string) => readFileSync(path.join(repository, file), "utf8");
const GIT_START = /(?<!formatCommandForDisplay)(?:\(|command:|\?\?)\s*["']git["']\s*[,;)\]}\n]/g;

const MAY_CONTINUE = [
  /: \(\) => (undefined|\{\})$/,
  /: catch \(err(or)?\) \{( const message = [^;]+;)? warnings\.push\([^;]+\); \}$/,
  /git-workspace-sync\.ts: catch \(error\) \{ identityError = error; /,
  /workspace-runtime\.ts: catch \{ failed \+= 1; \}$/,
  /nested-clone-migration\.ts: catch \(error\) \{ signal\?\.throwIfAborted\(\); const \{ reason, failure \} = workspaceMoveSkip\(error\);/,
];

type Syntax = { type: string; start: number; end: number; name?: string; id?: Syntax | null; init?: Syntax | null; body?: Syntax | null; local?: Syntax; block?: Syntax; handler?: Syntax | null; callee?: Syntax; object?: Syntax; property?: Syntax; arguments?: Syntax[] };
const isSyntax = (value: unknown): value is Syntax => typeof value === "object" && value !== null && typeof (value as Syntax).type === "string";
const partsOf = (syntax: Syntax) => Object.values(syntax).flatMap((value) => Array.isArray(value) ? value : [value]).filter(isSyntax);
const everyPart = (syntax: Syntax): Syntax[] => [syntax, ...partsOf(syntax).flatMap(everyPart)];

function findHiddenErrors(files: readonly string[], readText: (file: string) => string = read): string[] {
  const started = ["withServerGit", "withServerGitNetwork", "serverGit", "serverGitBytes", "withServerRepositoriesHeld", "prepareServerRepository"];
  const exported = new Set(started);
  const entries = files.map((file) => {
    const text = readText(file);
    const parts = everyPart(parseSync(file, text, { lang: "ts" }).program as unknown as Syntax);
    const functions = parts.flatMap((part) => part.type === "FunctionDeclaration" && part.id && part.body ? [{ name: part.id.name!, body: part.body }]
      : part.type === "VariableDeclarator" && part.id?.name && part.init?.body && /Function/.test(part.init.type) ? [{ name: part.id.name, body: part.init.body }] : [])
      .map(({ name, body }) => ({ name, uses: new Set(everyPart(body).flatMap((part) => part.type === "Identifier" ? [part.name!] : [])) }));
    const imported = parts.flatMap((part) => part.type === "ImportSpecifier" ? [part.local!.name!] : []);
    return { file, text, parts, functions, imported, startsGit: new Set(started) };
  });
  for (let isChanged = true; isChanged;) {
    isChanged = false;
    for (const { functions, imported, startsGit } of entries) {
      const found = [...imported.filter((name) => exported.has(name)), ...functions.filter(({ uses }) => [...uses].some((name) => startsGit.has(name))).map(({ name }) => name)];
      for (const name of found.filter((entry) => !startsGit.has(entry))) {
        startsGit.add(name);
        exported.add(name);
        isChanged = true;
      }
    }
  }
  return entries.flatMap(({ file, text, parts, startsGit }) => parts.flatMap((part) => {
    const method = part.type === "CallExpression" ? part.callee?.property?.name : null;
    const [work, handler] = part.type === "TryStatement" ? [part.block, part.handler]
      : method === "catch" ? [part.callee!.object, part.arguments![0]] : method === "then" ? [part.callee!.object, part.arguments![1]] : [];
    if (!work || !handler || !everyPart(work).some(({ type, name }) => type === "Identifier" && startsGit.has(name!))) return [];
    const shown = text.slice(handler.start, handler.end);
    return /\b(throwIfRepositoryUnavailable|ifGitFails|throw)\b/.test(shown) ? [] : [`${file}: ${shown.trim().replace(/\s+/g, " ")}`];
  }));
}

describe("starts of Git by the server", () => {
  it("are all known, so that a new one uses withServerGit or serverGit", () => {
    const found = Object.fromEntries(sources.map((file) => [file, (read(file).match(GIT_START) ?? []).length] as const).filter(([, count]) => count > 0));
    expect(found).toEqual({ ...HELPER, ...USES_HELPER, ...NO_TASK_REPOSITORY, ...STARTS_GIT_ITSELF });
  });

  it("never read a repository that is in use as if Git had found nothing", () => {
    expect(findHiddenErrors([...Object.keys(USES_HELPER), ...MOVED_COMPLETELY]).filter((entry) => !MAY_CONTINUE.some((pattern) => pattern.test(entry)))).toEqual([]);
  });

  it.each([
    ["a fallback", "const x = await serverGit([]).catch(() => null);"],
    ["a fallback after then", "const x = await serverGit([]).then((r) => r.stdout, () => null);"],
    ["a fallback of a function that starts Git", "async function look() { return await serverGit([]); }\nconst read = () => look();\nconst x = read().catch(() => { count += 1; return null; });"],
    ["a try block", "async function f() { try { const a = await serverGit([]); return a; } catch { return false; } }"],
    ["a helper in a variable", "async function f() { const start = isFar ? withServerGitNetwork : withServerGit; return start(); }\nconst x = f().catch(() => []);"],
  ])("are found when %s hides such a repository", (_name, text) => {
    expect(findHiddenErrors(["example.ts"], () => text)).toHaveLength(1);
    expect(findHiddenErrors(["example.ts"], () => text.replace(/=> (null|\[\])\)/, "=> { throwIfRepositoryUnavailable(error); })").replace("{ count", "{ throwIfRepositoryUnavailable(error); count").replace("catch {", "catch (error) { throwIfRepositoryUnavailable(error);"))).toEqual([]);
  });

  it("use the helper in every file that is listed as moved", () => {
    for (const file of [...Object.keys(USES_HELPER), ...MOVED_COMPLETELY]) expect(read(file), file).toMatch(/\b(withServerGit|serverGit|serverGitBytes)\(/);
  });
});
