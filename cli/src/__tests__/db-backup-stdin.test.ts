import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const loader = new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href;
const fixture = fileURLToPath(new URL("./db-backup-stdin-child.ts", import.meta.url));

describe("db:backup in a non-interactive script", () => {
  for (const mode of ["json", "text"]) {
    for (const outcome of ["success", "failure"]) {
      it(`leaves standard input unread in ${mode} mode after ${outcome}`, () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "paperclip-backup-stdin-"));
        try {
          const result = spawnSync(process.execPath, ["--import", loader, fixture, root, mode, outcome], {
            encoding: "utf8",
            input: "SENTINEL_NEXT_COMMAND\n",
            timeout: 15_000,
          });
          expect(result.error).toBeUndefined();
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(outcome === "success" ? "BACKUP_SUCCESS" : "EXPECTED_BACKUP_FAILURE");
          expect(result.stdout).toContain("UNREAD_STDIN=SENTINEL_NEXT_COMMAND");
          if (mode === "json" && outcome === "success") {
            expect(result.stdout).toContain('"backupFile": "test.sql.gz"');
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }, 20_000);
    }
  }

  it("fails the child on an unexpected backup error", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "paperclip-backup-stdin-"));
    try {
      const result = spawnSync(process.execPath, ["--import", loader, fixture, root, "text", "unexpected"], {
        encoding: "utf8",
        input: "SENTINEL_NEXT_COMMAND\n",
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("unexpected test failure");
      expect(result.stdout).not.toContain("EXPECTED_BACKUP_FAILURE");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("leaves standard input unread for JSON output even when both streams are TTYs", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "paperclip-backup-stdin-"));
    try {
      const result = spawnSync(process.execPath, ["--import", loader, fixture, root, "json", "success", "tty"], {
        encoding: "utf8",
        input: "SENTINEL_NEXT_COMMAND\n",
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("BACKUP_SUCCESS");
      expect(result.stdout).toContain("UNREAD_STDIN=SENTINEL_NEXT_COMMAND");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
