import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";
import { describe, expect, it } from "vitest";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HELPER: Record<string, number> = {
  "packages/adapter-utils/src/repository-settings.ts": 1,
  "packages/adapter-utils/src/server-git-network.ts": 1,
  "packages/adapter-utils/src/server-git-replace.ts": 1,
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
  "server/src/services/remote-workspace-capture-deadline.ts": 1,
  "server/src/services/remote-workspace-files.ts": 1,
  "server/src/services/remote-workspace-migration-git.ts": 2,
  "server/src/services/remote-workspace-readonly-inventory.ts": 1,
  "server/src/services/remote-workspace-snapshot-archive.ts": 1,
  "server/src/services/remote-workspace-transport.ts": 5,
  "server/src/services/repository-object-cache.ts": 4,
  "server/src/services/sandbox-cache-reclaim.ts": 1,
  "server/src/services/skill-source-git-snapshot.ts": 1,
};
const MOVED_COMPLETELY = ["git-workspace-restoration.ts", "heartbeat/workspaces.ts", "managed-repository-checkout.ts", "nested-clone-migration.ts", "nested-repository-worktrees.ts", "workspace-compaction.ts"].map((file) => `server/src/services/${file}`);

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

const ABOUT_REPOSITORIES = /^[^:]*(workspace|repositor|git-|nested|restor|working-cop|managed-runtime|\/ssh\.)[^:]*:/;
const CLEANS_UP = /: \(\) => (undefined|\{\})$/;
const REPORTS_THE_ERROR: Record<string, number> = {
  "packages/adapter-utils/src/git-workspace-sync.ts": 1,
  "packages/adapter-utils/src/remote-managed-runtime.ts": 2,
  "server/src/routes/execution-workspaces.ts": 1,
  "server/src/services/agent-directory-working-copies.ts": 3,
  "server/src/services/execution-workspaces.ts": 9,
  "server/src/services/git-credentials.ts": 2,
  "server/src/services/git-workspace-contents.ts": 1,
  "server/src/services/git-workspace-expiration.ts": 3,
  "server/src/services/github-workspace-delivery.ts": 1,
  "server/src/services/heartbeat/workspace-preparation.ts": 1,
  "server/src/services/isolated-repository-rehome.ts": 3,
  "server/src/services/native-runtime/native-workspace-finalizer.ts": 1,
  "server/src/services/nested-clone-migration.ts": 1,
  "server/src/services/nested-repository-worktrees.ts": 1,
  "server/src/services/recovery/legacy-workspace-rehome.ts": 1,
  "server/src/services/remote-workspace-migration.ts": 3,
  "server/src/services/workspace-recovery.ts": 2,
  "server/src/services/workspace-runtime.ts": 5,
};

type Syntax = { type: string; start: number; end: number; name?: string; id?: Syntax | null; init?: Syntax | null; body?: Syntax | null; local?: Syntax; block?: Syntax; handler?: Syntax | null; callee?: Syntax; object?: Syntax; property?: Syntax; arguments?: Syntax[]; param?: Syntax | null; params?: Syntax[]; argument?: Syntax | null; specifiers?: Syntax[]; imported?: Syntax; source?: Syntax; key?: Syntax; value?: unknown };
const isSyntax = (value: unknown): value is Syntax => typeof value === "object" && value !== null && typeof (value as Syntax).type === "string";
const partsOf = (syntax: Syntax) => Object.values(syntax).flatMap((value) => Array.isArray(value) ? value : [value]).filter(isSyntax);
function everyPart(syntax: Syntax): Syntax[] {
  const found: Syntax[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) for (const entry of value) visit(entry);
    else if (isSyntax(value)) {
      found.push(value);
      for (const key in value) visit(value[key as keyof Syntax]);
    }
  };
  visit(syntax);
  return found;
}

function fileOf(file: string, source: string): string {
  const place = source.startsWith(".") ? path.posix.join(path.posix.dirname(file), source) : source.replace(/^@paperclipai\/adapter-utils/, "packages/adapter-utils/src");
  return place.replace(/\.js$/, "").replace(/(\.ts)?$/, ".ts");
}

function identifiers(syntax: Syntax): string[] {
  return everyPart(syntax).filter((part) => part.type === "Identifier").map((part) => part.name!);
}

function uncheckedHandlers(parts: Syntax[], text: string) {
  const handlers: { uses: string[]; shown: string }[] = [];
  for (const part of parts) {
    const isTry = part.type === "TryStatement";
    const method = part.type === "CallExpression" ? part.callee?.property?.name : undefined;
    if (!isTry && method !== "catch" && method !== "then") continue;

    const work = isTry ? part.block : part.callee?.object;
    const handler = isTry ? part.handler : part.arguments?.[method === "then" ? 1 : 0];
    if (!work || !handler) continue;

    const shown = text.slice(handler.start, handler.end);
    const caught = isTry ? handler.param?.name : handler.params?.[0]?.name;
    const body = everyPart(handler);
    const passesOn = caught !== undefined && body.some(
      (inner) => inner.type === "ThrowStatement" && inner.argument?.type === "Identifier" && inner.argument.name === caught,
    );
    const isCause = body.some(
      (inner) => inner.type === "Property" && inner.key?.name === "cause" && isSyntax(inner.value) && inner.value.name === caught,
    );
    if (passesOn || isCause || /\b(throwIfRepositoryUnavailable|ifGitFails|ifGitGivesNoResult|restorationFailureAt)\b/.test(shown)) continue;

    handlers.push({ uses: identifiers(work), shown: shown.trim().replace(/\s+/g, " ") });
  }
  return handlers;
}

function findHiddenErrors(files: readonly string[], readText: (file: string) => string = read): string[] {
  const started = ["withServerGit", "withServerGitNetwork", "serverGit", "serverGitBytes", "withServerRepositoriesHeld", "cleanServerRepositories", "prepareServerRepository"];
  const entries = files.map((file) => {
    const text = readText(file);
    const program = parseSync(file, text, { lang: "ts" }).program as unknown as Syntax;
    const parts = everyPart(program);
    const shared = new Set(partsOf(program).flatMap((part) => [part, ...partsOf(part)]).filter(({ type }) => type === "VariableDeclaration").flatMap(partsOf));
    const functions = parts.flatMap((part) => /^(Function|Class)Declaration$/.test(part.type) && part.id && part.body ? [{ name: part.id.name!, body: part.body }]
      : part.type === "VariableDeclarator" && part.id?.name && part.init?.body && /Function/.test(part.init.type) ? [{ name: part.id.name, body: part.init.body }]
        : shared.has(part) && part.id?.name && part.init ? [{ name: part.id.name, body: part.init }] : [])
      .map(({ name, body }) => ({ name, uses: new Set(identifiers(body)) }));
    const imported = parts.flatMap((part) => part.type === "ImportDeclaration" ? part.specifiers!.filter(({ type }) => type === "ImportSpecifier")
      .map((entry) => ({ name: entry.local!.name!, original: entry.imported!.name!, from: fileOf(file, String(part.source!.value)) }))
      : part.type === "VariableDeclarator" && part.init ? everyPart(part.init).filter(({ type }) => type === "ImportExpression").flatMap(({ source }) =>
        everyPart(part.id!).filter(({ type, value }) => type === "Property" && isSyntax(value)).map((entry) => ({ name: (entry.value as Syntax).name!, original: entry.key!.name!, from: fileOf(file, String(source!.value)) }))) : []);
    // Resolve names across files without keeping every source tree alive.
    return { file, handlers: uncheckedHandlers(parts, text), functions, imported, startsGit: new Set(started) };
  });
  const byFile = new Map(entries.map((entry) => [entry.file, entry]));
  for (let isChanged = true; isChanged;) {
    isChanged = false;
    for (const { functions, imported, startsGit } of entries) {
      const found = [...imported.filter(({ original, from }) => byFile.get(from)?.startsGit.has(original)).map(({ name }) => name), ...functions.filter(({ uses }) => [...uses].some((name) => startsGit.has(name))).map(({ name }) => name)];
      for (const name of found.filter((entry) => !startsGit.has(entry))) {
        startsGit.add(name);
        isChanged = true;
      }
    }
  }
  return entries.flatMap(({ file, handlers, startsGit }) =>
    handlers.filter(({ uses }) => uses.some((name) => startsGit.has(name))).map(({ shown }) => `${file}: ${shown}`),
  );
}

describe("starts of Git by the server", () => {
  it("are all known, so that a new one uses withServerGit or serverGit", () => {
    const found = Object.fromEntries(sources.map((file) => [file, (read(file).match(GIT_START) ?? []).length] as const).filter(([, count]) => count > 0));
    expect(found).toEqual({ ...HELPER, ...USES_HELPER, ...NO_TASK_REPOSITORY, ...STARTS_GIT_ITSELF });
  });

  it("never read a repository that is in use as if Git had found nothing", () => {
    const found: Record<string, string[]> = {};
    for (const entry of findHiddenErrors(sources)) if (ABOUT_REPOSITORIES.test(entry) && !CLEANS_UP.test(entry)) (found[entry.slice(0, entry.indexOf(": "))] ??= []).push(entry);
    expect(Object.entries(found).filter(([file, entries]) => entries.length !== REPORTS_THE_ERROR[file])).toEqual([]);
    expect(Object.keys(REPORTS_THE_ERROR).filter((file) => !found[file])).toEqual([]);
  }, 60_000);

  it("continue without a result only in the known status checks", () => {
    const found = Object.fromEntries(sources.map((file) => [file, (read(file).match(/ifGitGivesNoResult\(\(\)/g) ?? []).length] as const).filter(([, count]) => count > 0));
    expect(found).toEqual({ "server/src/services/execution-workspaces.ts": 1, "server/src/services/fresh-workspace-seed.ts": 1, "server/src/services/workspace-runtime.ts": 2 });
  });

  it.each([
    ["a fallback", "const x = await serverGit([]).catch(() => null);"],
    ["a fallback after then", "const x = await serverGit([]).then((r) => r.stdout, () => null);"],
    ["a fallback of a function that starts Git", "async function look() { return await serverGit([]); }\nconst read = () => look();\nconst x = read().catch(() => { count += 1; return null; });"],
    ["a try block", "async function f() { try { const a = await serverGit([]); return a; } catch { return false; } }"],
    ["another error in its place", "const x = await serverGit([]).catch(() => { throw new Error('not a checkout'); });\nconst y = await serverGit([]).catch(ifGitFails(() => null));"],
    ["a queue of a class", "class Queue { run() { return serverGit([]); } }\nconst queue = new Queue();\nconst x = await queue.run().catch(() => null);"],
    ["a helper in a variable", "async function f() { const start = isFar ? withServerGitNetwork : withServerGit; return start(); }\nconst x = f().catch(() => []);"],
  ])("are found when %s hides such a repository", (_name, text) => {
    expect(findHiddenErrors(["example.ts"], () => text)).toHaveLength(1);
    expect(findHiddenErrors(["example.ts"], () => text.replace(/=> (null|\[\])\)/, "=> { throwIfRepositoryUnavailable(error); })").replace("() => { throw new Error('not a checkout'); }", "(error) => { throw error; }").replace("{ count", "{ throwIfRepositoryUnavailable(error); count").replace("catch {", "catch (error) { throwIfRepositoryUnavailable(error);"))).toEqual([]);
  });

  it("are followed across imports before checking error handlers", () => {
    const files: Record<string, string> = {
      "src/view.ts": `
        import { load as read } from "./data.js";
        read().then((result) => result.stdout, () => null);
        read().catch((error) => { throw new Error("busy", { cause: error }); });
        fetch("/status").catch(() => false);
      `,
      "src/data.ts": `
        const [{ look: query }] = await Promise.all([import("./git.js")]);
        export function load() { return query(); }
      `,
      "src/git.ts": "export function look() { return serverGit([]); }",
    };
    expect(findHiddenErrors(Object.keys(files), (file) => files[file]!)).toEqual(["src/view.ts: () => null"]);
  });

  it("use the helper in every file that is listed as moved", () => {
    for (const file of [...Object.keys(USES_HELPER), ...MOVED_COMPLETELY]) expect(read(file), file).toMatch(/\b(withServerGit|serverGit|serverGitBytes)\(/);
  });
});
