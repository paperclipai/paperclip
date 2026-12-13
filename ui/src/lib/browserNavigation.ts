import { appPath } from "@/lib/deployment-base-path";
export function navigateTopLevel(target: string) {
  window.location.assign(appPath(target));
}
