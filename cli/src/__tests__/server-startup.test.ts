import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CliServerStartupError, retryCliServerStartup } from "./helpers/server-startup.js";

const execFileAsync = promisify(execFile);

async function runChild(script: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(process.execPath, ["-e", script]);
    return stdout.trim();
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    if (typeof result.code !== "number") throw error;
    throw new CliServerStartupError(result.stdout, result.stderr, result.code);
  }
}

async function occupyPort() {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function listenerScript(port: number) {
  return `
    const server = require('node:net').createServer();
    server.on('error', (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    server.listen(${port}, '127.0.0.1', () => {
      console.log(server.address().port);
      server.close();
    });
  `;
}

describe("CLI test server startup", () => {
  it("starts a fresh attempt after a real listener bind collision", async () => {
    const occupied = await occupyPort();
    let attempts = 0;
    try {
      const port = await retryCliServerStartup(async () => {
        attempts += 1;
        return Number(await runChild(listenerScript(attempts === 1 ? occupied.port : 0)));
      });
      expect(attempts).toBe(2);
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(occupied.port);
    } finally {
      await occupied.close();
    }
  });

  it.each([
    [1, "invalid server configuration"],
    [2, "listen EADDRINUSE: address already in use 127.0.0.1:3100"],
  ])("preserves a non-bind startup failure (exit %s)", async (exitCode, stderr) => {
    let attempts = 0;
    await expect(retryCliServerStartup(async () => {
      attempts += 1;
      return await runChild(`console.error(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`);
    })).rejects.toMatchObject({ exitCode, stderr: `${stderr}\n` });
    expect(attempts).toBe(1);
  });

  it("fails after three bind collisions and retains the final diagnostics", async () => {
    const occupied = await occupyPort();
    let attempts = 0;
    try {
      await expect(retryCliServerStartup(async () => {
        attempts += 1;
        return await runChild(listenerScript(occupied.port));
      })).rejects.toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining(`EADDRINUSE: address already in use 127.0.0.1:${occupied.port}`),
      });
      expect(attempts).toBe(3);
    } finally {
      await occupied.close();
    }
  });
});
