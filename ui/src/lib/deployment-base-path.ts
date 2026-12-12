import { normalizeDeploymentBasePath, withDeploymentBasePath, stripDeploymentBasePath } from "@paperclipai/shared/deployment-base-path";

const runtimeBasePath = typeof document === "undefined"
  ? undefined
  : document.querySelector<HTMLMetaElement>('meta[name="paperclip-base-path"]')?.content;
const viteBasePath = import.meta.env.BASE_URL;
export const deploymentBasePath = normalizeDeploymentBasePath(
  runtimeBasePath ?? (viteBasePath === "./" ? "" : viteBasePath),
);

export function appPath(path: string): string {
  return withDeploymentBasePath(path, deploymentBasePath);
}

export function appPathname(pathname: string): string {
  return stripDeploymentBasePath(pathname, deploymentBasePath);
}
