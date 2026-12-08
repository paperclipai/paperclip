import os from "node:os";
import path from "node:path";

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function resolveCopilotHome(env: Record<string, unknown> = {}): string {
  const setting = (key: string) => nonEmpty(env[key]) ?? nonEmpty(process.env[key]);
  const copilotHome = setting("COPILOT_HOME");
  if (copilotHome) return path.resolve(copilotHome);
  const home = setting("HOME");
  return path.join(home ? path.resolve(home) : os.homedir(), ".copilot");
}
