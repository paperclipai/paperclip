import fs from "node:fs";
import path from "node:path";

export function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

export function resolveGeminiJsEntrypoint(cmdPath: string): string | null {
  if (!cmdPath) return null;
  if (/\.(m?js|cjs)$/i.test(cmdPath) && fs.existsSync(cmdPath)) {
    return cmdPath;
  }
  const dir = path.dirname(cmdPath);
  const candidates = [
    path.join(dir, "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"),
    path.join(dir, "..", "lib", "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"),
    path.join(dir, "node_modules", "@google", "gemini-cli", "dist", "index.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function findExecutableOnPath(name: string, envPath?: string): string | null {
  const pathDirs = (envPath ?? process.env.PATH ?? "").split(path.delimiter).map(d => d.trim()).filter(Boolean);
  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ".ps1", ""] : [""];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${name}${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;     
      } catch {}
    }
  }
  return null;
}

export function resolveGeminiExecutionCommand(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  if (process.platform === "win32") {
    let resolved = command;
    if (!path.isAbsolute(command)) {
      const found = findExecutableOnPath(command, (env?.PATH as string) || (env?.Path as string));
      if (found) resolved = found;
    }
    const jsEntry = resolveGeminiJsEntrypoint(resolved);
    if (jsEntry) {
      return {
        command: process.execPath,
        args: [jsEntry, ...args],
      };
    }
  }
  return { command, args };
}
