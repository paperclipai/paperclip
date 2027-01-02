import { describe, expect, it } from "vitest";
import { createEmbeddedPostgresLogBuffer, formatEmbeddedPostgresError } from "./embedded-postgres-error.js";

describe("formatEmbeddedPostgresError", () => {
  it("identifies semaphore exhaustion without recommending SQL lock changes", () => {
    const error = formatEmbeddedPostgresError(new Error(), {
      fallbackMessage: "startup failed",
      recentLogs: ["FATAL: could not create semaphores: No space left on device", "DETAIL: semget(123, 17, 03600)"],
    });
    expect(error.message).toContain("operating-system semaphores");
    expect(error.message).toContain("integration tests must not be skipped");
    expect(error.message).toContain("not disk exhaustion or a SQL lock limit");
  });
  it("adds a shared-memory hint when initdb logs expose the real cause", () => {
    const error = formatEmbeddedPostgresError("Postgres init script exited with code 1.", {
      fallbackMessage: "Failed to initialize embedded PostgreSQL cluster",
      recentLogs: [
        "running bootstrap script ...",
        "FATAL:  could not create shared memory segment: Cannot allocate memory",
        "DETAIL:  Failed system call was shmget(key=123, size=56, 03600).",
      ],
    });

    expect(error.message).toContain("could not allocate shared memory");
    expect(error.message).toContain("kern.sysv.shm");
    expect(error.message).toContain("could not create shared memory segment");
  });

  it.each([
    "FATAL:  pre-existing shared memory block is still in use",
    "FATAL:  pre-existing shared memory block (key 5432001, ID 98304) is still in use",
  ])("explains how to release a data directory held by a leftover process: %s", (fatalLine) => {
    const error = formatEmbeddedPostgresError(new Error(), {
      fallbackMessage: "Failed to start embedded PostgreSQL on port 54330",
      recentLogs: [fatalLine, "LOG:  database system is shut down"],
    });

    expect(error.message).toContain("Another PostgreSQL process still holds this data directory");
    expect(error.message).toContain("no other Paperclip server uses this data directory");
    expect(error.message).toContain("postgres.exe");
    expect(error.message).toContain("Do not delete the data directory");
    expect(error.message).not.toContain("kern.sysv.shm");
    expect(error.message).toContain(fatalLine);
  });

  it("keeps only recent non-empty log lines in the collector", () => {
    const buffer = createEmbeddedPostgresLogBuffer(2);
    buffer.append("line one\n\n");
    buffer.append("line two");
    buffer.append("line three");

    expect(buffer.getRecentLogs()).toEqual(["line two", "line three"]);
  });
});
