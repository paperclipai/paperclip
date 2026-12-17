import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryBusyError, withRepositoriesInUse, withRepositoryToItself } from "./repository-lock.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "repository-lock-"));
  vi.stubEnv("PAPERCLIP_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

async function holdInOtherProcess(begin: string) {
  const folder = path.join(home, "instances/default/locks/repositories");
  const file = path.join(folder, (await fs.readdir(folder)).find((name) => name.endsWith(".sqlite"))!);
  const child = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const database = new DatabaseSync(${JSON.stringify(file)});
    database.exec(${JSON.stringify(begin)});
    console.log("held");
    setInterval(() => database.isOpen, 1000);
  `], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return { child, ended: new Promise((resolve) => child.once("exit", resolve)) };
}

describe("repository lock", () => {
  it("lets several operations use one repository at the same time", async () => {
    let inside = 0;
    let most = 0;
    await Promise.all(Array.from({ length: 8 }, () => withRepositoriesInUse(["/a"], async () => {
      most = Math.max(most, inside += 1);
      await wait(20);
      inside -= 1;
    })));
    expect(most).toBe(8);
  });

  it("gives a repository to one cleaner only after the other operations end", async () => {
    const order: string[] = [];
    const use = withRepositoriesInUse(["/a"], async () => { await wait(150); order.push("used"); });
    await wait(40);
    const clean = withRepositoryToItself("/a", async () => { order.push("cleaning"); await wait(100); order.push("cleaned"); });
    await use;
    await wait(40);
    await withRepositoriesInUse(["/a"], async () => { order.push("used again"); });
    await clean;
    expect(order).toEqual(["used", "cleaning", "cleaned", "used again"]);
  });

  it("does not wait for itself inside an operation that already uses the repository", async () => {
    expect(await withRepositoriesInUse(["/b", "/a"], () => withRepositoriesInUse(["/a"], async () => "done", { waitMs: 50 }))).toBe("done");
  });

  it("takes several repositories in one order, so two operations cannot block each other", async () => {
    const both = (folders: string[]) => withRepositoriesInUse(folders, async () => { await wait(5); return 1; });
    expect(await Promise.all(Array.from({ length: 20 }, (_unused, index) => both(index % 2 ? ["/a", "/b"] : ["/b", "/a"])))).toHaveLength(20);
  });

  it("ends the wait with an error that can be tried again, and works after that", async () => {
    let release = () => {};
    const use = withRepositoriesInUse(["/a"], () => new Promise<void>((resolve) => { release = resolve; }));
    await wait(20);
    await expect(withRepositoryToItself("/a", async () => {}, { waitMs: 80 })).rejects.toMatchObject({ code: "workspace_repository_busy" });
    release();
    await use;
    expect(await withRepositoryToItself("/a", async () => "done")).toBe("done");
  });

  it("releases the repository when the operation fails", async () => {
    await expect(withRepositoriesInUse(["/a"], async () => { throw new Error("stopped"); })).rejects.toThrow("stopped");
    await expect(withRepositoryToItself("/a", async () => { throw new Error("stopped"); }, { waitMs: 50 })).rejects.toThrow("stopped");
    expect(await withRepositoryToItself("/a", async () => "done", { waitMs: 50 })).toBe("done");
  });

  it("says once that it waits", async () => {
    const messages: string[] = [];
    const use = withRepositoriesInUse(["/a"], () => wait(2_400));
    await wait(20);
    await withRepositoryToItself("/a", async () => {}, { onWait: (message) => { messages.push(message); } });
    await use;
    expect(messages).toEqual(["[paperclip] Waiting for another operation on this task's Git repository to finish.\n"]);
  });

  it.each([["BEGIN; SELECT count(*) FROM sqlite_master;", false], ["BEGIN EXCLUSIVE;", true]])("works between processes and is free again after a process dies (%s)", async (begin, blocksUse) => {
    await withRepositoriesInUse(["/a"], async () => {});
    const { child, ended } = await holdInOtherProcess(begin);
    await expect(withRepositoryToItself("/a", async () => {}, { waitMs: 60 })).rejects.toBeInstanceOf(RepositoryBusyError);
    const use = withRepositoriesInUse(["/a"], async () => "used", { waitMs: 60 });
    if (blocksUse) await expect(use).rejects.toBeInstanceOf(RepositoryBusyError);
    else expect(await use).toBe("used");
    child.kill("SIGKILL");
    await ended;
    expect(await withRepositoryToItself("/a", async () => "cleaned", { waitMs: 1_000 })).toBe("cleaned");
  });

  it("keeps the lock in Paperclip's own folder, readable only by the server", async () => {
    await withRepositoriesInUse(["/a"], async () => {});
    const folder = path.join(home, "instances/default/locks/repositories");
    const [name] = await fs.readdir(folder);
    expect([(await fs.stat(folder)).mode & 0o777, (await fs.stat(path.join(folder, name!))).mode & 0o777]).toEqual([0o700, 0o600]);
  });
});
