import { execFile, spawn } from "node:child_process";
import { Socket } from "node:net";

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const IDLE_MS = 30_000;
const MAX_REPLY_BYTES = 4096;

function mirroredNetworking() {
  return new Promise<boolean>((resolve) => {
    execFile("/usr/bin/wslinfo", ["--networking-mode"], { timeout: 1000, maxBuffer: 1024 },
      (error, output) => resolve(!error && output.trim() === "mirrored"));
  });
}

// Only decimal process identifiers enter the script. Keep FILETIME as text
// because converting it to a JavaScript number would lose precision.
function hostScript(identity: string) {
  const match = /^([1-9]\d{0,9}):([1-9]\d{0,18})$/.exec(identity);
  if (!match || Number(match[1]) > 0xffffffff || BigInt(match[2]!) > 0x7fffffffffffffffn) return null;
  const [, pid, started] = match;
  return `
$ErrorActionPreference = 'Stop'
while ($null -ne ($line = [Console]::ReadLine())) {
  $tag, $list = $line.Split('|')
  $ports = [uint16[]]$list.Split(',')
  $client = Get-Process -Id ${pid}
  if ($client.StartTime.ToFileTimeUtc() -ne ${started}L) { exit 1 }
  if ($client.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { exit 1 }
  $process = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
  $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
  if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
  $connections = Get-NetTCPConnection -State Established -OwningProcess ${pid} -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -RemotePort $ports -ErrorAction SilentlyContinue | Select-Object -First 128
  if ((Get-Process -Id ${pid}).StartTime.ToFileTimeUtc() -ne ${started}L) { exit 1 }
  $pairs = foreach ($c in $connections) { '{0}:{1}' -f $c.LocalPort, $c.RemotePort }
  [Console]::WriteLine(('{0}|{1}' -f $tag, ($pairs -join ',')))
}
`;
}

function startHelper(script: string) {
  const child = spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { stdio: ["pipe", "pipe", "ignore"] });
  // The helper reads EOF when the server exits. Do not keep a CLI alive while idle.
  child.unref();
  for (const pipe of [child.stdin, child.stdout]) {
    if (pipe instanceof Socket) pipe.unref();
  }
  return child;
}

type Snapshot = ReadonlySet<string> | null;

// One request at a time. A reply belongs exclusively to the batch that
// requested it. Never carry positive evidence across connections.
export function createWindowsHostQuery(identity: string) {
  const script = hostScript(identity);
  if (!script) return undefined;
  let child: ReturnType<typeof startHelper> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let sequence = 0;
  let pending: ((snapshot: Snapshot) => void) | undefined;
  let buffer = "";

  function stop() {
    clearTimeout(timer);
    const old = child;
    child = undefined;
    buffer = "";
    old?.stdin.destroy();
    old?.kill();
    pending?.(null);
    pending = undefined;
  }

  function onData(chunk: Buffer) {
    if (!pending || buffer.length + chunk.length > MAX_REPLY_BYTES) return stop();
    buffer += chunk.toString("utf8");
    if (!buffer.includes("\n")) return;
    const line = buffer.replace(/\r?\n$/, "");
    const prefix = `${sequence}|`;
    if (!line.startsWith(prefix)) return stop();
    const payload = line.slice(prefix.length);
    const pairs = payload ? payload.split(",") : [];
    if (!pairs.every((pair) => /^\d{1,5}:\d{1,5}$/.test(pair))) return stop();
    buffer = "";
    clearTimeout(timer);
    timer = setTimeout(stop, IDLE_MS).unref();
    pending(new Set(pairs));
    pending = undefined;
  }

  return async (ports: readonly number[], deadline: number): Promise<Snapshot> => {
    if (!child) {
      if (!(await mirroredNetworking()) || performance.now() >= deadline) return null;
      const worker = startHelper(script);
      child = worker;
      const failed = () => { if (worker === child) stop(); };
      worker.once("error", failed);
      worker.once("close", failed);
      worker.stdin.on("error", failed);
      worker.stdout.on("error", failed);
      worker.stdout.on("data", (data: Buffer) => { if (worker === child) onData(data); });
    }
    clearTimeout(timer);
    return new Promise<Snapshot>((resolve) => {
      pending = resolve;
      timer = setTimeout(stop, Math.max(1, deadline - performance.now()));
      child!.stdin.write(`${++sequence}|${ports.join(",")}\n`);
    });
  };
}
