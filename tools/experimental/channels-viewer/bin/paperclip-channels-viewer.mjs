#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createChannelsViewerServer,
  discoverLocalViewerAuth,
  loadPaperclipSdk,
} from "../src/server.mjs";

const HELP_TEXT = `paperclip-channels-viewer — experimental minimal web viewer for Paperclip Channels

Usage:
  ./tools/experimental/channels-viewer/bin/paperclip-channels-viewer.mjs [options]

Options:
  -p, --port <port>            Local port to listen on (default: 4310)
  -H, --host <host>            Host interface to bind (default: 127.0.0.1)
      --allow-remote           Allow binding to a non-loopback --host (requires --remote-token)
      --remote-token <secret>  Access token (>=16 chars) required on non-loopback binds
      --allow-host <host>      Additional Host header value to accept (repeatable)
      --api-base <url>         Paperclip API base URL (defaults to PAPERCLIP_API_URL or context.json)
      --company <id|prefix>    Company UUID or issue prefix
      --as <profile>           Act as headless profile or connected agent (e.g. julian, ci-bot)
      --open                   Open the viewer URL in your default browser
  -h, --help                   Print this help message and exit
`;

export function parseViewerCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string", short: "p" },
      host: { type: "string", short: "H" },
      "allow-remote": { type: "boolean", default: false },
      "remote-token": { type: "string" },
      "allow-host": { type: "string", multiple: true },
      "api-base": { type: "string" },
      company: { type: "string" },
      as: { type: "string" },
      open: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  const rawPort = values.port ?? process.env.PORT ?? "4310";
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port "${rawPort}": expected an integer between 0 and 65535.`);
  }

  return {
    help: Boolean(values.help),
    port,
    host: (values.host ?? "127.0.0.1").trim(),
    allowRemote: Boolean(values["allow-remote"]),
    remoteToken: values["remote-token"]?.trim() || undefined,
    allowedHosts: Array.isArray(values["allow-host"])
      ? values["allow-host"].map((h) => h.trim()).filter(Boolean)
      : [],
    apiBase: values["api-base"]?.trim() || undefined,
    company: values.company?.trim() || undefined,
    profile: values.as !== undefined ? values.as.trim() : undefined,
    open: Boolean(values.open),
  };
}

function openBrowserSafely(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;

  const platform = process.platform;
  const cmd =
    platform === "darwin"
      ? { file: "open", args: [parsed.href] }
      : platform === "win32"
        ? { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", parsed.href] }
        : { file: "xdg-open", args: [parsed.href] };

  try {
    const child = spawn(cmd.file, cmd.args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Non-fatal in headless environments
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseViewerCliArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const sdk = await loadPaperclipSdk();
  const discovery = discoverLocalViewerAuth({
    apiBase: opts.apiBase,
    company: opts.company,
    profile: opts.profile,
  });

  const viewer = await createChannelsViewerServer({
    sdk,
    host: opts.host,
    port: opts.port,
    allowRemote: opts.allowRemote,
    remoteToken: opts.remoteToken,
    allowedHosts: opts.allowedHosts,
    apiBase: opts.apiBase,
    company: opts.company,
    profile: opts.profile,
  });

  const bound = await viewer.listen(opts.port);

  let companySummary = discovery.company || "(resolving on first request)";
  if (discovery.hasUntrustedAmbientCredentials) {
    companySummary =
      "blocked (untrusted repo-local apiBase with ambient credentials; pass --api-base to trust)";
  } else {
    try {
      const stripAuthFetch =
        discovery.apiBaseFromRepoLocal && discovery.authSource !== "profile"
          ? async (input, init) => {
              const headers = new Headers(init?.headers);
              headers.delete("authorization");
              return globalThis.fetch(input, { ...init, headers });
            }
          : undefined;
      const probe = sdk.paperclip({
        apiBase: discovery.apiBase,
        ...(opts.company ? { company: opts.company } : {}),
        profile: discovery.profile,
        ...(stripAuthFetch ? { fetch: stripAuthFetch } : {}),
      });
      const whoami = await probe.whoami();
      companySummary = `${whoami.companyName} [${whoami.companyPrefix}] (${whoami.agentIdentityPolicy})`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      companySummary = `unreachable or unauthenticated (${msg})`;
    }
  }

  const bannerLines = [
    "",
    "  paperclip channels viewer (experimental)",
    "  ────────────────────────────────────────",
    `  viewer url  : ${bound.url}`,
    `  api base    : ${discovery.apiBase}`,
    `  company     : ${companySummary}`,
    `  auth source : ${discovery.authSource}`,
    `  profile     : ${discovery.profile ? `--as ${discovery.profile}` : "(default principal)"}`,
    "",
  ];
  process.stdout.write(`${bannerLines.join("\n")}\n`);

  if (opts.open) openBrowserSafely(bound.url);

  const shutdown = async () => {
    await viewer.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`paperclip-channels-viewer: ${msg}\n`);
    process.exit(1);
  });
}
