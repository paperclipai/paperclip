import { installBasePathFetch, readBasePath } from "./base-path";

export const appBasePath: string = typeof document === "undefined" ? "" : readBasePath(document);

if (typeof window !== "undefined") {
  installBasePathFetch(window, appBasePath);
}
