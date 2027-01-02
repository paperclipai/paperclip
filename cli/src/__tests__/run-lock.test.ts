import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PaperclipAlreadyRunningError, acquireRunLock, isLivePaperclipProcess } from "../run-lock.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function lockPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-run-lock-"));
  roots.push(root);
  return path.join(root, "run.lock");
}

describe("acquireRunLock", () => {
  it("refuses a second server while the first owner is alive", () => {
    const file = lockPath();
    fs.writeFileSync(file, "424242\n");

    expect(() => acquireRunLock("default", { lockPath: file, isOwnerAlive: () => true })).toThrow(
      PaperclipAlreadyRunningError,
    );
    expect(fs.readFileSync(file, "utf8").trim()).toBe("424242");
  });

  it("replaces a lock left by a dead process", () => {
    const file = lockPath();
    fs.writeFileSync(file, "424242\n");

    const lock = acquireRunLock("default", { lockPath: file, isOwnerAlive: () => false });

    expect(fs.readFileSync(file, "utf8").trim()).toBe(String(process.pid));
    lock.release();
  });

  it("keeps the lock after startup and removes it only on release", () => {
    const file = lockPath();

    const lock = acquireRunLock("default", { lockPath: file, isOwnerAlive: () => true });
    expect(fs.existsSync(file)).toBe(true);
    const sameProcessLock = acquireRunLock("default", { lockPath: file, isOwnerAlive: () => true });

    lock.release();
    sameProcessLock.release();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it("does not remove a lock that another process took over", () => {
    const file = lockPath();
    const lock = acquireRunLock("default", { lockPath: file });
    fs.writeFileSync(file, "424242\n");

    lock.release();

    expect(fs.readFileSync(file, "utf8").trim()).toBe("424242");
  });

  it("leaves a lock that another starter took over while this one checked the stale owner", () => {
    const file = lockPath();
    fs.writeFileSync(file, "424242\n");
    const isOwnerAlive = (pid: number) => {
      if (pid === 424242) {
        fs.rmSync(file);
        fs.writeFileSync(file, "515151\n");
        return false;
      }
      return pid === 515151;
    };

    expect(() => acquireRunLock("default", { lockPath: file, isOwnerAlive })).toThrow(PaperclipAlreadyRunningError);
    expect(fs.readFileSync(file, "utf8").trim()).toBe("515151");
    expect(fs.existsSync(`${file}.takeover`)).toBe(false);
  });

  it("clears a takeover marker left by a starter that died during takeover", () => {
    const file = lockPath();
    fs.writeFileSync(file, "424242\n");
    fs.mkdirSync(`${file}.takeover`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.takeover`, old, old);

    const lock = acquireRunLock("default", { lockPath: file, isOwnerAlive: () => false });

    expect(fs.readFileSync(file, "utf8").trim()).toBe(String(process.pid));
    expect(fs.existsSync(`${file}.takeover`)).toBe(false);
    lock.release();
  });

  it("reads the command line of a live pid to tell a Paperclip owner from a recycled pid", () => {
    expect(isLivePaperclipProcess(process.pid)).toBe(process.argv.join(" ").includes("paperclip"));
  });
});
