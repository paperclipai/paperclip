import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import {
  cleanupGitHubOperationLaunchers,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  adapterExecutionTargetDuplexObservabilityRecorder,
  githubOperationLauncherDirectory,
  prepareGitHubOperationLaunchers,
  runAdapterExecutionTargetProcess,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import { githubBrokerEnvironment } from "@paperclipai/adapter-utils/github-launcher";

type Binding = { companyId: string; agentId: string; issueId: string; runId: string };
type LauncherInput = Parameters<typeof prepareGitHubOperationLaunchers>[0];
export type NativeGitHubAccess = Awaited<ReturnType<typeof createNativeGitHubAccess>>;

const launcherOwners = new Map<string, symbol>();

/** A process-lifetime transport, with authority only while its controller owns a run.
 * No run token or GitHub credential is stored in the provider's environment/files.
 * The resolver still checks the active run and current identity/grants per operation.
 */
export async function createNativeGitHubAccess(input: {
  scope: Omit<Binding, "runId">;
  target: LauncherInput["target"];
  cwd: string;
  env: NodeJS.ProcessEnv;
  resolveCredentials: (binding: Binding) => Promise<unknown>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  launcherKey?: string;
}, startBridge = startAdapterExecutionTargetPaperclipBridge, deps: {
  prepareLaunchers?: typeof prepareGitHubOperationLaunchers;
  runProcess?: typeof runAdapterExecutionTargetProcess;
} = {}) {
  const prepareLaunchers = deps.prepareLaunchers ?? prepareGitHubOperationLaunchers;
  const runProcess = deps.runProcess ?? runAdapterExecutionTargetProcess;
  const duplexRequested = adapterExecutionTargetEnablesSandboxDuplexBridge(input.target);
  const token = randomBytes(32).toString("hex");
  const location = { runId: `native-session-${randomUUID()}`, target: input.target };
  const launcherLocation = input.launcherKey === undefined ? location : {
    runId: `native-github-${createHash("sha256").update(input.launcherKey).digest("hex").slice(0, 32)}`,
    target: input.target,
  };
  const launcherDirectory = githubOperationLauncherDirectory(launcherLocation);
  const launcherOwner = Symbol("GitHub launcher owner");
  let active: Binding | null = null;
  let stopped = false;
  let ready = true;
  let stopping: Promise<void> | undefined;
  let bridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;
  const stopBridge = async () => {
    bridge?.markOrderlyCompletion?.();
    await bridge?.stop();
    bridge = null;
  };
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    req.resume();
    const reply = (status: number, body: unknown) => {
      res.writeHead(status);
      res.end(JSON.stringify(body));
    };
    const bearer = req.headers.authorization ?? "";
    const expected = `Bearer ${token}`;
    if (req.headers.origin || req.headers.cookie || req.headers["sec-fetch-site"] ||
        Buffer.byteLength(bearer) !== Buffer.byteLength(expected) ||
        !timingSafeEqual(Buffer.from(bearer), Buffer.from(expected))) {
      reply(403, { error: "GitHub session authentication required" });
      return;
    }
    if (req.method !== "POST" || req.url !== "/runtime-tools/github/credentials") {
      reply(404, { error: "Unknown GitHub session operation" });
      return;
    }
    const binding = active;
    if (!binding || stopped) {
      reply(403, { error: "No active GitHub run" });
      return;
    }
    try {
      // Bind at receipt; body/headers cannot select a run or responsible user.
      const result = await input.resolveCredentials({ ...binding });
      if (active !== binding || stopped) {
        reply(403, { error: "GitHub run ended during credential acquisition" });
        return;
      }
      reply(200, result);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      // Never leak secret-store/provider errors. Preserve steering's retry signal.
      reply(status === 409 ? 409 : status === 403 ? 403 : 503,
        { error: "GitHub credentials unavailable" });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  const stop = (options: { preserveLaunchers?: boolean } = {}) => stopping ??= (async () => {
    stopped = true;
    active = null;
    server.closeAllConnections();
    const removeLaunchers = !options.preserveLaunchers && launcherOwners.get(launcherDirectory) === launcherOwner;
    if (removeLaunchers) launcherOwners.delete(launcherDirectory);
    const results = await Promise.allSettled([
      stopBridge(),
      new Promise<void>(resolve => server.close(() => resolve())),
      ...(launcherLocation !== location ? [cleanupGitHubOperationLaunchers(location)] : []),
      ...(removeLaunchers ? [cleanupGitHubOperationLaunchers(launcherLocation)] : []),
    ]);
    if (results.some(result => result.status === "rejected")) {
      await input.onLog?.("stderr", "[paperclip] GitHub session cleanup incomplete.\n").catch(() => undefined);
    }
  })();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("GitHub broker did not listen");
    const url = `http://127.0.0.1:${address.port}`;
    const stageLaunchers = (broker: { url: string; token: string }) => {
      launcherOwners.set(launcherDirectory, launcherOwner);
      return prepareLaunchers({
        ...launcherLocation, cwd: input.cwd, ...(input.target?.kind === "remote" ? { broker } : {}),
        env: {
          ...githubBrokerEnvironment({ PATH: input.env.PATH }, broker),
          // Never retain an old run's bridge authentication override.
          PAPERCLIP_GITHUB_BRIDGE_TOKEN: broker.token,
        },
      });
    };
    const startVerifiedBridge = async (enableSandboxDuplexBridge: boolean): Promise<{
      bridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>>;
      env: Record<string, string> | null;
      launcherError?: unknown;
    }> => {
      bridge = await startBridge({
        ...location,
        runtimeRootDir: input.target?.kind === "remote"
          ? githubOperationLauncherDirectory(location)
          : null,
        adapterKey: "native-github",
        hostApiToken: token,
        hostApiUrl: url,
        enableSandboxDuplexBridge,
        duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(input.target),
        onLog: input.onLog,
      });
      if (input.target?.kind === "remote" && !bridge) {
        throw new Error("GitHub session requires a remote callback bridge");
      }
      if (!bridge) return { bridge: null, env: null };
      // A gateway greeting does not prove that HTTP/2 can carry a request.
      // Probe from the execution target in parallel with launcher staging
      // before publishing the endpoint. No run is active yet, so this checks
      // transport/authentication without acquiring a GitHub credential, and
      // Promise.allSettled ensures launcher staging drains before any retry
      // or anonymous overwrite.
      const candidateBroker = {
        url: bridge.env.PAPERCLIP_API_URL ?? url,
        token: bridge.env.PAPERCLIP_API_KEY ?? token,
      };
      const [probeResult, launchersResult] = await Promise.allSettled([
        runProcess(location.runId, input.target, "node", ["-e", `
        (async () => {
          const response = await fetch(process.env.PAPERCLIP_API_URL + '/runtime-tools/github/credentials', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
            headers: { authorization: 'Bearer ' + process.env.PAPERCLIP_API_KEY, 'content-type': 'application/json' },
            body: '{}',
          });
          const body = await response.json();
          if (response.status !== 403 || body.error !== 'No active GitHub run') process.exitCode = 1;
        })().catch(() => { process.exitCode = 1; });
      `], { cwd: input.cwd, env: bridge.env, timeoutSec: 15, graceSec: 1, onLog: async () => {} }),
        stageLaunchers(candidateBroker),
      ]);
      const probeOk = probeResult.status === "fulfilled"
        && probeResult.value.exitCode === 0
        && !probeResult.value.timedOut
        && !bridge.readRunDisposition?.().failed;
      if (!probeOk) {
        throw new Error("GitHub session transport verification failed");
      }
      if (launchersResult.status === "rejected") {
        return { bridge, env: null, launcherError: launchersResult.reason };
      }
      return { bridge, env: launchersResult.value };
    };
    let stagedEnv: Record<string, string> | null = null;
    let launcherError: unknown = undefined;
    const currentBridge = () => bridge;
    try {
      let verified: Awaited<ReturnType<typeof startVerifiedBridge>>;
      try {
        verified = await startVerifiedBridge(duplexRequested);
      } catch (error) {
        if (!duplexRequested || currentBridge()?.env.PAPERCLIP_API_BRIDGE_MODE !== "http2_v1") throw error;
        // Only the inactive readiness probe can have crossed this bridge.
        // Replacing it cannot replay an agent command or change its identity.
        await stopBridge();
        await input.onLog?.("stderr", "[paperclip] GitHub HTTP/2 startup check failed; retrying with the file bridge.\n").catch(() => undefined);
        verified = await startVerifiedBridge(false);
      }
      bridge = verified.bridge;
      stagedEnv = verified.env;
      launcherError = verified.launcherError;
    } catch {
      // GitHub remains optional. Stage anonymous wrappers for this session;
      // the supervisor retries transport setup on the next run.
      ready = false;
      stagedEnv = null;
      // Stop an unverified transport now, including its remote queue polling.
      // Retain ownership if cleanup throws so the outer teardown can retry it.
      await stopBridge();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await input.onLog?.("stderr", "[paperclip] GitHub runtime transport unavailable; continuing without managed GitHub access.\n").catch(() => undefined);
    }
    if (launcherError !== undefined) throw launcherError;
    const broker = {
      url: ready ? bridge?.env.PAPERCLIP_API_URL ?? url : "",
      token: ready ? bridge?.env.PAPERCLIP_API_KEY ?? token : "",
    };
    const env = stagedEnv ?? await stageLaunchers(broker);
    return {
      env,
      get ready() { return ready && !stopped && bridge?.readRunDisposition?.().failed !== true; },
      duplexRequested,
      activate(binding: Binding) {
        if (stopped || active) throw new Error("GitHub session is closed or busy");
        if (binding.companyId !== input.scope.companyId || binding.agentId !== input.scope.agentId ||
            binding.issueId !== input.scope.issueId) throw new Error("GitHub session scope mismatch");
        const owner = { ...binding };
        active = owner;
        return () => { if (active === owner) active = null; };
      },
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}
