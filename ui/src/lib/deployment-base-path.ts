import { withDeploymentBasePath, stripDeploymentBasePath } from "@paperclipai/shared/deployment-base-path";

export const deploymentBasePath = import.meta.env.BASE_URL.replace(/\/$/, "");

export function appPath(path: string): string {
  return withDeploymentBasePath(path, deploymentBasePath);
}

export function appPathname(pathname: string): string {
  return stripDeploymentBasePath(pathname, deploymentBasePath);
}
