import fs from "node:fs/promises";
import path from "node:path";

export async function resolveManagedHermesHome(
  config: Record<string, unknown>,
  companyId: string,
  agentId?: string,
): Promise<string> {
  if (process.platform === "win32") throw new Error("Managed Hermes gateways require a Unix host.");
  const configuredHome = (config.env as Record<string, unknown> | undefined)?.HERMES_HOME;
  if (typeof configuredHome !== "string" || !path.isAbsolute(configuredHome)) {
    throw new Error("Managed Hermes gateways require an absolute HERMES_HOME in adapter config.");
  }
  if (
    Array.isArray(config.extraArgs)
    && config.extraArgs.some((arg) => typeof arg === "string" && /^(?:-p|--profile(?:=|$))/.test(arg))
  ) {
    throw new Error("Managed Hermes gateways use the default profile of their dedicated home.");
  }
  const home = await fs.realpath(configuredHome);
  const stat = await fs.stat(home);
  if (
    !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0
    || path.basename(path.dirname(home)) === "profiles"
  ) {
    throw new Error("The dedicated Hermes home must be a private standalone directory owned by Paperclip.");
  }
  const owner = JSON.parse(await fs.readFile(path.join(home, "paperclip-gateway-owner.json"), "utf8"));
  if (
    owner?.companyId !== companyId || typeof owner?.agentId !== "string" || !owner.agentId.trim()
    || (agentId !== undefined && owner.agentId !== agentId)
  ) {
    throw new Error("The dedicated Hermes home is not provisioned for this Paperclip company and agent.");
  }
  return home;
}
