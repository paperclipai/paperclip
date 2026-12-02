import { getStoredBoardCredential } from "../client/board-auth.js";

export type LocalHealthResult = {
  ok: boolean;
  serverVersion: string | null;
  deploymentMode: string | null;
  error?: string;
};

export function buildLocalAppUrl(host: string | undefined, port: number): string {
  const configuredHost = host?.trim();
  const reachableHost = !configuredHost || configuredHost === "0.0.0.0" || configuredHost === "::"
    ? "127.0.0.1"
    : configuredHost;
  const urlHost = reachableHost.includes(":") && !reachableHost.startsWith("[")
    ? `[${reachableHost}]`
    : reachableHost;
  return `http://${urlHost}:${port}`;
}

export function buildLocalHealthUrl(host: string | undefined, port: number): string {
  return `${buildLocalAppUrl(host, port)}/api/health`;
}

function readLocalBoardAuthHeader(apiBase: string): Record<string, string> | undefined {
  try {
    const credential = getStoredBoardCredential(apiBase);
    if (credential?.token) {
      return { Authorization: `Bearer ${credential.token}` };
    }
  } catch {
  }
  return undefined;
}

export async function probeLocalHealth(
  host: string | undefined,
  port: number,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<LocalHealthResult> {
  const apiBase = buildLocalAppUrl(host, port);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2_000;
  try {
    const headers = readLocalBoardAuthHeader(apiBase);
    let response = await fetchImpl(`${apiBase}/api/health`, {
      ...(headers ? { headers } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (headers && (response.status === 401 || response.status === 403)) {
      response = await fetchImpl(`${apiBase}/api/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    const body = (await response.json()) as {
      status?: unknown;
      serverVersion?: unknown;
      version?: unknown;
      deploymentMode?: unknown;
    };
    const serverVersion = typeof body.serverVersion === "string"
      ? body.serverVersion
      : typeof body.version === "string"
        ? body.version
        : null;
    const deploymentMode = typeof body.deploymentMode === "string" ? body.deploymentMode : null;
    return { ok: response.ok && body.status === "ok", serverVersion, deploymentMode };
  } catch (error) {
    return {
      ok: false,
      serverVersion: null,
      deploymentMode: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
