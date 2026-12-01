import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Router } from "express";
import { assertInstanceAdmin } from "./authz.js";

/**
 * Ramble (voice capture in the new-task flow) hears the person through Hex, the
 * local dictation app on this machine. Hex has a CLI that drives the one running
 * Hex over its owner-only local API, so the server is only a thin bridge:
 *
 *   POST /hex-dictation/start   `hex dictation start --print --raw` (held open)
 *   POST /hex-dictation/stop    `hex dictation stop`, then answers with what the held start printed
 *   POST /hex-dictation/cancel  `hex dictation cancel`
 *
 * Only an instance admin (the local board in local_trusted mode) can reach it,
 * and it answers `installed: false` on hosts without Hex.
 */

type HexExit = { code: number | null; stdout: string; stderr: string };

export type HexDictationStatus = {
  installed: boolean;
  running: boolean;
  /** Hex's own versioned JSON status reply, passed through for the UI. */
  detail: Record<string, unknown> | null;
  /** A short machine code for the UI: "not-installed", "not-running", "no-model", "busy", "ready". */
  state: "not-installed" | "not-running" | "no-model" | "busy" | "ready";
  message: string | null;
};

const HEX_NOT_RUNNING_EXIT = 3;
const HEX_NO_SPEECH_EXIT = 4;

export function resolveHexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    env.PAPERCLIP_HEX_BIN,
    "/Applications/Hex.app/Contents/MacOS/hex",
    path.join(homedir(), "Applications/Hex.app/Contents/MacOS/hex"),
    "/opt/homebrew/bin/hex",
    "/usr/local/bin/hex",
  ].filter((value): value is string => Boolean(value && value.trim()));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function runHex(bin: string, args: string[], timeoutMs: number): Promise<HexExit> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
        ? ((error as unknown as { code: number }).code)
        : error ? 1 : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function parseJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function stringField(value: Record<string, unknown> | null, ...keys: string[]): string | null {
  for (const key of keys) {
    const found = value?.[key];
    if (typeof found === "string" && found.trim()) return found;
  }
  return null;
}

/** Reads Hex's `status --json` reply leniently: the reply is versioned, so only a few words are relied on. */
export function classifyHexStatus(exit: HexExit): Omit<HexDictationStatus, "installed"> {
  const detail = parseJson(exit.stdout);
  const code = stringField(detail, "code");
  const message = stringField(detail, "message") ?? (exit.stderr.trim() || null);
  if (exit.code === HEX_NOT_RUNNING_EXIT || code === "not-running") {
    return { running: false, detail, state: "not-running", message };
  }
  const haystack = JSON.stringify(detail ?? {}).toLowerCase();
  if (code === "no-model" || /no (speech |transcription )?model|model[^"]*"(?:none|null)"/.test(haystack)) {
    return { running: true, detail, state: "no-model", message };
  }
  if (/"(?:recording|transcribing|dictating|listening)"/.test(haystack)) {
    return { running: true, detail, state: "busy", message };
  }
  return { running: true, detail, state: "ready", message };
}

/** What a printing `hex dictation start` answered: the transcript, as text or inside a JSON reply. */
export function transcriptFromHexOutput(exit: HexExit): string {
  if (exit.code === HEX_NO_SPEECH_EXIT) return "";
  const json = parseJson(exit.stdout);
  if (json) {
    return stringField(json, "transcript", "text", "output") ?? "";
  }
  return exit.stdout.trim();
}

type ActiveDictation = {
  child: ChildProcess;
  done: Promise<HexExit>;
  startedAt: number;
};

export function hexDictationRoutes(opts: { resolveBin?: () => string | null } = {}) {
  const router = Router();
  const resolveBin = opts.resolveBin ?? (() => resolveHexBinary());
  let active: ActiveDictation | null = null;

  async function status(): Promise<HexDictationStatus> {
    const bin = resolveBin();
    if (!bin) {
      return { installed: false, running: false, detail: null, state: "not-installed", message: "Hex isn't installed on this computer." };
    }
    const exit = await runHex(bin, ["status", "--json"], 5_000);
    return { installed: true, ...classifyHexStatus(exit) };
  }

  router.use("/hex-dictation", (req, res, next) => {
    assertInstanceAdmin(req);
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/hex-dictation/status", async (_req, res) => {
    res.json({ ...(await status()), listening: Boolean(active) });
  });

  /** Opens Hex (`hex start` waits until it answers). */
  router.post("/hex-dictation/open", async (_req, res) => {
    const bin = resolveBin();
    if (!bin) {
      res.status(409).json({ error: "Hex isn't installed on this computer." });
      return;
    }
    await runHex(bin, ["start"], 30_000);
    res.json(await status());
  });

  /** Opens Hex's window, where a speech model is picked. */
  router.post("/hex-dictation/window", async (_req, res) => {
    const bin = resolveBin();
    if (!bin) {
      res.status(409).json({ error: "Hex isn't installed on this computer." });
      return;
    }
    await runHex(bin, ["window", "show"], 10_000);
    res.json({ ok: true });
  });

  router.post("/hex-dictation/start", async (_req, res) => {
    const bin = resolveBin();
    if (!bin) {
      res.status(409).json({ error: "Hex isn't installed on this computer.", state: "not-installed" });
      return;
    }
    if (active) {
      res.json({ ok: true, alreadyListening: true });
      return;
    }
    const current = await status();
    if (current.state !== "ready") {
      res.status(409).json({ error: current.message ?? "Hex can't listen right now.", state: current.state });
      return;
    }
    const child = spawn(bin, ["dictation", "start", "--print", "--raw"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    const done = new Promise<HexExit>((resolve) => {
      child.on("error", (error) => resolve({ code: 1, stdout, stderr: stderr || error.message }));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    const session: ActiveDictation = { child, done, startedAt: Date.now() };
    active = session;
    void done.then(() => { if (active === session) active = null; });
    // A start that dies at once (Hex busy, refused) answers here rather than at stop.
    const early = await Promise.race([done, new Promise<null>((resolve) => setTimeout(() => resolve(null), 400))]);
    if (early) {
      res.status(409).json({ error: early.stderr.trim() || "Hex didn't start listening.", state: "busy" });
      return;
    }
    res.json({ ok: true });
  });

  router.post("/hex-dictation/stop", async (_req, res) => {
    const bin = resolveBin();
    const session = active;
    if (!bin || !session) {
      res.json({ text: "", heard: false });
      return;
    }
    await runHex(bin, ["dictation", "stop"], 10_000);
    const timeout = new Promise<HexExit>((resolve) =>
      setTimeout(() => resolve({ code: 1, stdout: "", stderr: "Hex took too long to transcribe." }), 120_000),
    );
    const exit = await Promise.race([session.done, timeout]);
    if (active === session) active = null;
    if (exit.code !== 0 && exit.code !== HEX_NO_SPEECH_EXIT) {
      session.child.kill();
      res.status(502).json({ error: exit.stderr.trim() || "Hex couldn't transcribe that." });
      return;
    }
    const text = transcriptFromHexOutput(exit);
    res.json({ text, heard: Boolean(text) });
  });

  router.post("/hex-dictation/cancel", async (_req, res) => {
    const bin = resolveBin();
    const session = active;
    active = null;
    if (bin && session) {
      await runHex(bin, ["dictation", "cancel"], 10_000);
      setTimeout(() => { if (session.child.exitCode === null) session.child.kill(); }, 3_000);
    }
    res.json({ ok: true });
  });

  return router;
}
