export type LiveOrigin<T extends string | undefined = string> = T | (() => T);

export function resolveLiveOrigin<T extends string | undefined>(source: LiveOrigin<T>): T {
  return typeof source === "function" ? source() : source;
}
