import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asRepositoryError, isRepositoryInUseHere, RepositoryBusyError, withRepositoriesInUse, withRepositoryToItself } from "./repository-lock.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "repository-lock-"));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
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

  it("gives a cleaner its turn while other operations keep coming", async () => {
    let isCleaned = false;
    const operations: Array<Promise<void>> = [];
    const end = Date.now() + 900;
    const keepComing = (async () => {
      while (Date.now() < end && !isCleaned) {
        operations.push(withRepositoriesInUse(["/a"], () => wait(60).then(() => {})));
        await wait(20);
      }
    })();
    await wait(30);
    await withRepositoryToItself("/a", async () => { isCleaned = true; }, { waitMs: 600 });
    await keepComing;
    await Promise.all(operations);
    expect(isCleaned).toBe(true);
  });

  it("lets an operation go on that the waiting cleaner would block for good", async () => {
    const operation = withRepositoriesInUse(["/a"], async () => {
      await wait(60);
      return await new Promise<string>((resolve, reject) => { setImmediate(() => withRepositoriesInUse(["/a", "/b"], async () => "done", { waitMs: 400 }).then(resolve, reject)); });
    });
    await wait(20);
    const clean = withRepositoryToItself("/a", async () => "cleaned", { waitMs: 900 });
    expect(await operation).toBe("done");
    expect(await clean).toBe("cleaned");
  });

  it("ends the wait of each operation at its own limit, and the longer one goes on", async () => {
    await withRepositoriesInUse(["/a"], async () => {});
    const { child, ended } = await holdInOtherProcess("BEGIN EXCLUSIVE;");
    const long = withRepositoriesInUse(["/a"], async () => "long", { waitMs: 5_000 });
    await wait(20);
    const startedAt = Date.now();
    await expect(withRepositoriesInUse(["/a"], async () => "short", { waitMs: 100 })).rejects.toBeInstanceOf(RepositoryBusyError);
    expect(Date.now() - startedAt).toBeLessThan(600);
    child.kill("SIGKILL");
    await ended;
    expect(await long).toBe("long");
  });

  it("goes on for a longer wait when the operation that came first gives up", async () => {
    await withRepositoriesInUse(["/a"], async () => {});
    const { child, ended } = await holdInOtherProcess("BEGIN EXCLUSIVE;");
    const short = withRepositoriesInUse(["/a"], async () => "short", { waitMs: 80 });
    const long = withRepositoriesInUse(["/a"], async () => "long", { waitMs: 5_000 });
    await expect(short).rejects.toBeInstanceOf(RepositoryBusyError);
    child.kill("SIGKILL");
    await ended;
    expect(await long).toBe("long");
  });

  it("does not wait for itself inside an operation that already uses the repository", async () => {
    expect(await withRepositoriesInUse(["/b", "/a"], () => withRepositoriesInUse(["/a"], async () => "done", { waitMs: 50 }))).toBe("done");
  });

  it.each([["an operation", 1], ["an operation inside another one", 2]])("does not count later work as a part of %s that has ended", async (_name, depth) => {
    let goOn = () => {};
    const isNext = new Promise<void>((resolve) => { goOn = resolve; });
    let later: Promise<unknown> = Promise.resolve();
    const start = async () => {
      later = isNext.then(async () => [isRepositoryInUseHere("/a"), await withRepositoriesInUse(["/a"], async () => "used", { waitMs: 100 }).catch((error: { code: string }) => error.code)]);
    };
    await withRepositoriesInUse(["/a"], () => depth === 1 ? start() : withRepositoriesInUse(["/a"], start));
    await withRepositoryToItself("/a", async () => {
      goOn();
      expect(await later).toEqual([false, "workspace_repository_busy"]);
    });
  });

  it("keeps the repository for an operation that started inside another one and ends after it", async () => {
    const order: string[] = [];
    let inner: Promise<void> = Promise.resolve();
    await withRepositoriesInUse(["/a"], async () => {
      inner = withRepositoriesInUse(["/a"], async () => { await wait(150); order.push("inner ended"); });
      await wait(20);
    });
    await withRepositoryToItself("/a", async () => { order.push("cleaned"); });
    await inner;
    expect(order).toEqual(["inner ended", "cleaned"]);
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

  it.skipIf(process.getuid?.() === 0)("says that the server may not write there, and does not call that a repository in use", async () => {
    const folder = path.join(home, "instances/default/locks");
    await fs.mkdir(folder, { recursive: true });
    await fs.chmod(folder, 0o500);
    for (const use of [() => withRepositoriesInUse(["/a"], async () => {}), () => withRepositoryToItself("/a", async () => {})]) {
      await expect(use()).rejects.toMatchObject({ code: "workspace_repository_not_writable", reason: "the server has no permission to write there" });
    }
    await fs.chmod(folder, 0o700);
    await withRepositoryToItself("/a", async () => {});
  });

  it.each([
    [{ code: "ENOSPC" }, "the disk of the server is full"], [{ code: "EDQUOT" }, "the disk of the server is full"], [{ errcode: 13 }, "the disk of the server is full"],
    [{ code: "EROFS" }, "the server has no permission to write there"], [{ errcode: 8 }, "the server has no permission to write there"],
    [{ code: "EIO" }, "writing to the disk of the server failed"],
  ])("names the reason of the write error %j", (problem, reason) => {
    const error = Object.assign(new Error("original"), problem);
    expect(asRepositoryError(error)).toMatchObject({ code: "workspace_repository_not_writable", reason, cause: error });
  });
});
