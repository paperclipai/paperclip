import type { LocalPeerEndpoints } from "./local-agent-process-boundary.js";
import { createWindowsHostQuery } from "./wsl-windows-host.js";

const MAX_OUTSTANDING = 64;
const MAX_PORTS = 4;
const LOOKUP_MS = 6500;
const SCAN_MS = 5000;
const MIN_INTERVAL_MS = 500;
const FAILURE_BACKOFF_MS = 5000;
const DENIAL_MS = 1000;
const MAX_DENIALS = 256;

function isLoopback(address: string) {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1";
}

function isPort(port: number) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

interface Request {
  key: string;
  deadline: number;
  resolve: (trusted: boolean) => void;
}

// Mirrored WSL preserves both TCP endpoints. Each batch reads only the
// selected process's connections, regardless of how many clients are waiting.
export function createWindowsPeerCheck(identity: string) {
  const query = createWindowsHostQuery(identity);
  if (!query) return undefined;
  const denied = new Map<string, number>();
  const ports = new Set<number>();
  let queued: Request[] = [];
  let outstanding = 0;
  let nextScan = 0;
  let retryAt = 0;

  const scan = async () => {
    const batch = queued;
    queued = [];
    const targets = [...ports];
    ports.clear();
    const start = performance.now();
    const deadline = Math.min(batch[0]!.deadline, start + SCAN_MS);
    nextScan = start + MIN_INTERVAL_MS;
    const reply = start < deadline
      ? await query(targets, deadline).catch(() => null)
      : null;
    const now = performance.now();
    // A busy event loop can deliver the reply before the overdue timer fires.
    const snapshot = now < deadline ? reply : null;
    if (!snapshot) retryAt = now + FAILURE_BACKOFF_MS;
    for (const request of batch) {
      const trusted = now < request.deadline && snapshot?.has(request.key) === true;
      if (!trusted && snapshot) {
        if (denied.size >= MAX_DENIALS) denied.delete(denied.keys().next().value!);
        denied.set(request.key, now + DENIAL_MS);
      }
      request.resolve(trusted);
    }
    outstanding -= batch.length;
    if (!snapshot) {
      for (const request of queued) request.resolve(false);
      queued = [];
      ports.clear();
      outstanding = 0;
    } else if (queued.length) {
      schedule();
    }
  };

  function schedule() {
    const wait = nextScan - performance.now();
    if (wait > 0) setTimeout(scan, Math.ceil(wait));
    else queueMicrotask(scan);
  }

  return (socket: LocalPeerEndpoints): Promise<boolean> => {
    if (!isLoopback(socket.remoteAddress) || !isLoopback(socket.localAddress)
      || !isPort(socket.remotePort) || !isPort(socket.localPort)) return Promise.resolve(false);
    const now = performance.now();
    const key = `${socket.remotePort}:${socket.localPort}`;
    if (now < retryAt || now < (denied.get(key) ?? 0) || outstanding >= MAX_OUTSTANDING
      || (ports.size >= MAX_PORTS && !ports.has(socket.localPort))) return Promise.resolve(false);

    ports.add(socket.localPort);
    return new Promise<boolean>((resolve) => {
      // Include time spent waiting behind another snapshot in the budget.
      const timer = setTimeout(() => resolve(false), LOOKUP_MS);
      queued.push({
        key,
        deadline: now + LOOKUP_MS,
        resolve(trusted) {
          clearTimeout(timer);
          resolve(trusted);
        },
      });
      outstanding += 1;
      if (outstanding === 1) schedule();
    });
  };
}
