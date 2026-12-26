import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const wrapper = fileURLToPath(new URL("../../test/support/private-host-control.py", import.meta.url));

// The wrapper's forward thread stays blocked reading stdin after the native
// child exits. Normal interpreter shutdown then aborted with SIGABRT, which on
// macOS opened a "Python quit unexpectedly" dialog for every test run.
it.skipIf(process.platform === "win32")("exits cleanly while its stdin is still open", async () => {
  const child = spawn("python3", [wrapper, "/bin/sh", "-c", "sleep 0.3"], {
    detached: true, stdio: ["pipe", "pipe", "ignore"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.destroy();

  expect(exit).toEqual({ code: 0, signal: null });
  expect(stdout).toContain('"fixture": "exited"');
}, 15_000);

it.skipIf(process.platform === "win32")("reports an allowlisted bind failure without exposing child diagnostics", async () => {
  for (const marker of ["runner_ingress_bind_conflict", "unrecognized-error"]) {
    const child = spawn("python3", [wrapper, "/bin/sh", "-c", `head -c 1048576 /dev/zero; echo '${marker}: synthetic-private-diagnostic' >&2; sleep 0.1; exit 1`], {
      detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    await new Promise<void>(resolve => child.on("close", () => resolve()));
    child.stdin.destroy();
    const receipt = stdout.trim().split("\n").map(line => JSON.parse(line)).find(value => value.fixture === "exited");
    expect(receipt).toMatchObject({ code: 1, signal: null });
    expect(receipt.failure).toBe(marker === "runner_ingress_bind_conflict" ? marker : undefined);
    expect(stdout).not.toContain("synthetic-private-diagnostic");
    expect(stdout).not.toContain("unrecognized-error");
  }
}, 15_000);

it.skipIf(process.platform === "win32")("does not wait for descendants to close their diagnostic pipe", async () => {
  const child = spawn("python3", [wrapper, "/bin/sh", "-c", "sleep 0.1; sleep 30 & exit 1"], {
    detached: true, stdio: ["pipe", "pipe", "ignore"],
  });
  child.stdout.resume();
  const stop = () => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exit = await Promise.race([
      new Promise<number | null>(resolve => child.on("close", code => resolve(code))),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("wrapper waited for inherited diagnostics")), 5_000); }),
    ]);
    expect(exit).toBe(0);
  } finally {
    clearTimeout(timer);
    child.stdin.destroy();
    stop();
  }
}, 15_000);
