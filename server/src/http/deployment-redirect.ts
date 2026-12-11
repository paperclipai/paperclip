import type { RequestHandler } from "express";
import { withDeploymentBasePath } from "@paperclipai/shared/deployment-base-path";

export function deploymentRedirect(prefix: string): RequestHandler {
  return (_req, res, next) => {
    if (prefix) {
      const location = res.location.bind(res);
      res.location = (target: string) => location(withDeploymentBasePath(target, prefix));
    }
    next();
  };
}
