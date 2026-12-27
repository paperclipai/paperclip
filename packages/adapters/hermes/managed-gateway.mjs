import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

delete process.env.BETTER_AUTH_SECRET;
delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
delete process.env.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET;

const [command, ...chatArgs] = process.argv.slice(2);
const home = process.env.HERMES_HOME;
const stateFile = path.join(home, "gateway_state.json");
const cancellation = new AbortController();
let gateway;
let chat;

function start(args, stdio) {
  const child = spawn(command, ["--profile", "default", ...args], { stdio });
  const result = new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("close", (code) => resolve(code ?? 1));
  });
  return { child, result };
}

async function stop(invocation) {
  if (!invocation || invocation.child.exitCode !== null || invocation.child.signalCode !== null) return;
  invocation.child.kill("SIGTERM");
  const escalation = setTimeout(() => invocation.child.kill("SIGKILL"), 3_000);
  try {
    await invocation.result;
  } finally {
    clearTimeout(escalation);
  }
}

async function waitForGateway() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    cancellation.signal.throwIfAborted();
    if (!gateway.child.pid || gateway.child.exitCode !== null || gateway.child.signalCode !== null) {
      throw new Error("The dedicated Hermes gateway exited during startup. Check the gateway log in its Hermes home.");
    }
    const state = await readFile(stateFile, "utf8").then(JSON.parse).catch((error) => {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    });
    if (state?.pid === gateway.child.pid && state.hermes_home === home && state.gateway_state === "running") return;
    await delay(100, undefined, { signal: cancellation.signal });
  }
  throw new Error("The dedicated Hermes gateway did not become ready within 60 seconds.");
}

async function run() {
  const existingSocket = await lstat(path.join(home, "gateway.sock")).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingSocket) throw new Error("A Hermes gateway socket already exists in this home.");

  cancellation.signal.throwIfAborted();
  gateway = start(
    ["gateway", "run", "--sessions-only", "--external-supervisor", "--no-supervise", "--quiet"],
    "ignore",
  );
  await waitForGateway();
  cancellation.signal.throwIfAborted();

  chat = start(chatArgs, "inherit");
  const interrupted = new Promise((_, reject) => {
    cancellation.signal.addEventListener("abort", () => reject(cancellation.signal.reason), { once: true });
  });
  process.exitCode = await Promise.race([
    chat.result,
    gateway.result.then(() => {
      throw new Error("The dedicated Hermes gateway stopped during the run.");
    }),
    interrupted,
  ]);
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => cancellation.abort(new Error("Hermes run cancelled.")));
}

try {
  await run();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
} finally {
  await stop(chat);
  await stop(gateway);
}
