import type { Environment } from "@paperclipai/shared";

export function environmentConnectionDetail(
  environment: Pick<Environment, "driver" | "config">,
): string | null {
  if (environment.driver !== "ssh") return null;
  const host = typeof environment.config.host === "string" ? environment.config.host : "SSH host";
  const username = typeof environment.config.username === "string" ? environment.config.username : "user";
  return `${host} · ${username}`;
}
