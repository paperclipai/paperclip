import os from "node:os";

const HOME_IN_TEXT =
  /(?:(?<=file:\/\/)|(?<![\w.~/-]))(?:\/(?:home|Users)\/(?:\w[\w.@+*-]*(?=\/)|\w\*+(?![\w.@+-]))|\/root(?=\/))/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function displayHomePathsInText(value: string, homeDir: string = os.homedir()): string {
  const home = homeDir.replace(/\/+$/, "");
  const own = home.startsWith("/") && home.length > 1
    ? value.replace(new RegExp(`(?<![\\w.~/-])${escapeRegExp(home)}(?=/|$|[^\\w.@+-])`, "g"), "~")
    : value;
  return own.replace(HOME_IN_TEXT, "~");
}

export function displayHomePathsInValue<T>(value: T, homeDir: string = os.homedir()): T {
  if (typeof value === "string") return displayHomePathsInText(value, homeDir) as T;
  if (Array.isArray(value)) {
    const next = value.map((item) => displayHomePathsInValue(item, homeDir));
    return next.some((item, index) => item !== value[index]) ? next as T : value;
  }
  if (typeof value !== "object" || value === null) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  let next: Record<string, unknown> | null = null;
  for (const [key, item] of Object.entries(value)) {
    const shown = displayHomePathsInValue(item, homeDir);
    if (shown !== item) (next ??= { ...(value as Record<string, unknown>) })[key] = shown;
  }
  return (next ?? value) as T;
}
