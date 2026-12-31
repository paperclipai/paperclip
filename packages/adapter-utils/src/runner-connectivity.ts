import type { AdapterExecutionTarget } from "./execution-target.js";
import type { SshRemoteExecutionSpec } from "./ssh.js";

export const PAPERCLIP_RUNNER_INGRESS_PORT = 43_127;
export const PAPERCLIP_RUNNER_CONNECT_PATH_PREFIX = "/api/runner/v1/connect";

export function hasSshTunnelSpec(
  spec: Partial<SshRemoteExecutionSpec> | null | undefined,
): spec is SshRemoteExecutionSpec {
  if (!spec) return false;
  const host = typeof spec.host === "string" ? spec.host.trim() : "";
  const username = typeof spec.username === "string" ? spec.username.trim() : "";
  return (
    host.length > 0 &&
    !host.startsWith("-") &&
    username.length > 0 &&
    !username.startsWith("-") &&
    typeof spec.port === "number" &&
    Number.isInteger(spec.port) &&
    spec.port >= 1 &&
    spec.port <= 65535
  );
}

export function parseLoopbackListenerPort(listenerAddress: unknown): number | null {
  if (typeof listenerAddress !== "string") return null;
  const match = /^127\.0\.0\.1:(\d+)$/.exec(listenerAddress.trim());
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export interface SecretHeader {
  readonly name: string;
  readonly value: string;
}

export interface RunnerIngressEndpoint {
  readonly kind: "authenticated_websocket" | "ssh_loopback_websocket";
  readonly websocketUrl: string;
  readonly secretHeaders: readonly SecretHeader[];
  readonly generation: string;
  needsRefresh?(): boolean;
  refresh(): Promise<RunnerIngressEndpoint>;
  close(): Promise<void>;
}

export type PaperclipRunnerTransport =
  | {
      readonly mode: "local_loopback";
      readonly connectUrl: string;
    }
  | {
      readonly mode: "direct_outbound";
      readonly connectUrl: string;
      readonly caBundlePath?: string;
    }
  | {
      readonly mode: "provider_ingress";
      readonly listenAddress: "0.0.0.0";
      readonly listenPort: number;
      readonly listenPath: string;
      readonly ingress: RunnerIngressEndpoint;
    }
  | {
      readonly mode: "ssh_tunnel";
      readonly listenAddress: "127.0.0.1";
      readonly listenPort: number;
      readonly listenPath: string;
      readonly ingress: RunnerIngressEndpoint;
    };

type RunnerIngressAuthorization =
  | {
      /** Per-run authorization resolved by the native runtime selection policy. */
      readonly runnerIngressAuthorized: boolean;
      /** @deprecated Use runnerIngressAuthorized. Retained for API compatibility. */
      readonly enableRunnerPreviewIngress?: boolean;
    }
  | {
      readonly runnerIngressAuthorized?: never;
      /** @deprecated Use runnerIngressAuthorized. Retained for API compatibility. */
      readonly enableRunnerPreviewIngress: boolean;
    };

export class PaperclipRunnerTransportError extends Error {
  readonly code:
    | "runner_transport_ineligible"
    | "runner_direct_wss_failed"
    | "runner_ingress_unavailable";

  constructor(
    code: PaperclipRunnerTransportError["code"],
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "PaperclipRunnerTransportError";
    this.code = code;
  }
}

function connectPath(runId: string): string {
  if (!runId || runId.includes("/") || runId.includes("?") || runId.includes("#")) {
    throw new PaperclipRunnerTransportError(
      "runner_transport_ineligible",
      "Runner run id is not safe for a WebSocket route.",
    );
  }
  return `${PAPERCLIP_RUNNER_CONNECT_PATH_PREFIX}/${encodeURIComponent(runId)}`;
}

export function resolveConfiguredRunnerPublicUrl(input: {
  env: NodeJS.ProcessEnv;
  target?: AdapterExecutionTarget | null;
}): string | null {
  const explicit = input.env.PAPERCLIP_RUNNER_PUBLIC_URL?.trim();
  if (explicit) {
    return explicit;
  }

  if (
    input.target?.kind !== "remote" ||
    input.target.transport !== "sandbox" ||
    input.target.effectiveCapabilities?.runnerWebSocketIngress === true ||
    input.target.requireRunnerWebSocketIngress === true
  ) {
    return null;
  }

  const publicUrl = input.env.PAPERCLIP_PUBLIC_URL?.trim();
  if (!publicUrl) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return null;
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return null;
  }

  url.protocol = "wss:";
  return url.pathname === "/"
    ? url.origin
    : `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function buildDirectRunnerConnectUrl(input: {
  runnerPublicUrl: string;
  runId: string;
}): string {
  let url: URL;
  try {
    url = new URL(input.runnerPublicUrl);
  } catch (error) {
    throw new PaperclipRunnerTransportError(
      "runner_direct_wss_failed",
      "The configured runner public URL is invalid.",
      { cause: error },
    );
  }
  if (url.protocol !== "wss:") {
    throw new PaperclipRunnerTransportError(
      "runner_direct_wss_failed",
      "Remote runner connectivity requires a wss: runner public URL.",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PaperclipRunnerTransportError(
      "runner_direct_wss_failed",
      "Runner public URLs cannot contain userinfo, a query string, or a fragment.",
    );
  }
  url.pathname = `${url.pathname.replace(/\/$/, "")}${connectPath(input.runId)}`;
  return url.toString();
}

export async function resolvePaperclipRunnerTransport(input: {
  target: AdapterExecutionTarget;
  runId: string;
  localConnectUrl: string;
  runnerPublicUrl?: string | null;
  runnerCaBundlePath?: string | null;
  getRunnerIngressEndpoint?: (input: {
    leaseId: string;
    port: number;
    path: string;
  }) => Promise<RunnerIngressEndpoint>;
  acquireSshRunnerIngress?: (input: {
    spec: SshRemoteExecutionSpec;
    path: string;
    remotePort?: number;
  }) => Promise<{ remotePort: number; ingress: RunnerIngressEndpoint }>;
  sshRunnerRemotePort?: number | null;
} & RunnerIngressAuthorization): Promise<PaperclipRunnerTransport> {
  if (input.target.kind === "local") {
    return { mode: "local_loopback", connectUrl: input.localConnectUrl };
  }

  if (
    input.target.transport === "sandbox" &&
    input.target.requireRunnerWebSocketIngress === true &&
    input.target.effectiveCapabilities?.runnerWebSocketIngress !== true
  ) {
    throw new PaperclipRunnerTransportError(
      "runner_ingress_unavailable",
      "Sandbox runner execution requires provider WebSocket ingress capability.",
    );
  }

  if (
    input.target.transport === "sandbox" &&
    input.target.effectiveCapabilities?.runnerWebSocketIngress === true
  ) {
    const ingressAuthorized =
      input.runnerIngressAuthorized ?? input.enableRunnerPreviewIngress ?? false;
    if (!ingressAuthorized) {
      throw new PaperclipRunnerTransportError(
        "runner_ingress_unavailable",
        "Runner ingress is not authorized for this Paperclip Runner run.",
      );
    }
    const getRunnerIngressEndpoint =
      input.getRunnerIngressEndpoint ?? input.target.getRunnerIngressEndpoint;
    if (!input.target.leaseId || !getRunnerIngressEndpoint) {
      throw new PaperclipRunnerTransportError(
        "runner_ingress_unavailable",
        "The sandbox runner ingress provider is unavailable for this lease.",
      );
    }
    const path = connectPath(input.runId);
    const ingress = await getRunnerIngressEndpoint({
      leaseId: input.target.leaseId,
      port: PAPERCLIP_RUNNER_INGRESS_PORT,
      path,
    });
    return {
      mode: "provider_ingress",
      listenAddress: "0.0.0.0",
      listenPort: PAPERCLIP_RUNNER_INGRESS_PORT,
      listenPath: path,
      ingress,
    };
  }

  if (input.runnerPublicUrl) {
    return {
      mode: "direct_outbound",
      connectUrl: buildDirectRunnerConnectUrl({
        runnerPublicUrl: input.runnerPublicUrl,
        runId: input.runId,
      }),
      ...(input.runnerCaBundlePath
        ? { caBundlePath: input.runnerCaBundlePath }
        : {}),
    };
  }

  if (input.target.transport === "ssh" && hasSshTunnelSpec(input.target.spec)) {
    if (!input.acquireSshRunnerIngress) {
      throw new PaperclipRunnerTransportError(
        "runner_ingress_unavailable",
        "The SSH runner tunnel provider is unavailable for this target.",
      );
    }
    const path = connectPath(input.runId);
    const { remotePort, ingress } = await input.acquireSshRunnerIngress({
      spec: input.target.spec,
      path,
      ...(input.sshRunnerRemotePort != null ? { remotePort: input.sshRunnerRemotePort } : {}),
    });
    return {
      mode: "ssh_tunnel",
      listenAddress: "127.0.0.1",
      listenPort: remotePort,
      listenPath: path,
      ingress,
    };
  }

  throw new PaperclipRunnerTransportError(
    "runner_transport_ineligible",
    "The remote execution target has neither runner WebSocket ingress nor an explicit runner public URL.",
  );
}
