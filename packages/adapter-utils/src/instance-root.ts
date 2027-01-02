import os from "node:os";
import path from "node:path";

const DEFAULT_PAPERCLIP_INSTANCE_ID = "default";
const PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

function expandHomePrefix(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.resolve(os.homedir(), value.slice(2));
  return value;
}

export function resolvePaperclipInstanceRootForAdapter(
  input: {
    homeDir?: string;
    instanceId?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): string {
  const env = input.env ?? process.env;
  const homeRaw = input.homeDir?.trim() || env.PAPERCLIP_HOME?.trim();
  const homeDir = path.resolve(
    homeRaw
      ? expandHomePrefix(homeRaw)
      : path.resolve(os.homedir(), ".paperclip"),
  );
  const instanceId =
    input.instanceId?.trim() ||
    env.PAPERCLIP_INSTANCE_ID?.trim() ||
    DEFAULT_PAPERCLIP_INSTANCE_ID;
  if (!PATH_SEGMENT_RE.test(instanceId))
    throw new Error(`Invalid PAPERCLIP_INSTANCE_ID '${instanceId}'.`);
  return path.resolve(homeDir, "instances", instanceId);
}
