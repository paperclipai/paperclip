import type { LocalPeerEndpoints } from "./local-agent-process-boundary.js";

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
type RunCommand = (command: string, args: string[]) => Promise<string | null>;

function isLoopback(address: string) {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1";
}

function isPort(port: number) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

// Mirrored WSL preserves the host client's TCP endpoints. A Windows PID
// belongs to a separate namespace and must never enter Linux ancestry checks.
export async function findTrustedWindowsPeers(
  identity: string,
  sockets: readonly LocalPeerEndpoints[],
  run: RunCommand,
): Promise<Set<LocalPeerEndpoints>> {
  const trusted = new Set<LocalPeerEndpoints>();
  const match = /^([1-9]\d{0,9}):([1-9]\d{0,18})$/.exec(identity);
  if (!match || Number(match[1]) > 0xffffffff || BigInt(match[2]!) > 0x7fffffffffffffffn) return trusted;
  const candidates = sockets.filter((socket) =>
    isLoopback(socket.remoteAddress) && isLoopback(socket.localAddress)
    && isPort(socket.remotePort) && isPort(socket.localPort));
  if (!candidates.length) return trusted;
  const mode = await run("/usr/bin/wslinfo", ["--networking-mode"]);
  if (mode?.trim() !== "mirrored") return trusted;

  // Only decimal integers enter the command. Keep the FILETIME as a string
  // because a JavaScript number would lose precision. Check it on both sides
  // of the socket query so PID reuse cannot transfer the operator's trust.
  const [, pid, started] = match;
  const ports = [...new Set(candidates.map((socket) => socket.localPort))].join(",");
  const script = `
$ErrorActionPreference = 'Stop'
$client = Get-Process -Id ${pid}
if ($client.StartTime.ToFileTimeUtc() -ne ${started}L) { exit 1 }
if ($client.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { exit 1 }
$process = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
$owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
$connections = Get-NetTCPConnection -State Established -OwningProcess ${pid} -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -RemotePort ${ports}
if ((Get-Process -Id ${pid}).StartTime.ToFileTimeUtc() -ne ${started}L) { exit 1 }
foreach ($c in $connections) { [Console]::WriteLine(('{0}:{1}' -f $c.LocalPort, $c.RemotePort)) }
`;
  const output = await run(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]);
  if (!output) return trusted;
  const pairs = new Set(output.trim().split(/\r?\n/));
  for (const pair of pairs) {
    if (!/^\d{1,5}:\d{1,5}$/.test(pair)) return trusted;
  }
  for (const socket of candidates) {
    if (pairs.has(`${socket.remotePort}:${socket.localPort}`)) trusted.add(socket);
  }
  return trusted;
}
