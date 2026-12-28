import { instanceIdForConfigPath, resolvePaperclipInstanceId } from "../config/home.js";
import { detectServiceManager, type ServiceManagerDetection } from "../services/service-manager.js";
import type { CheckResult } from "./index.js";

export async function logCheck(
  configPath: string,
  detect: (instanceId: string) => Promise<ServiceManagerDetection> = (instanceId) =>
    detectServiceManager({ instanceId }),
): Promise<CheckResult> {
  const instanceId = instanceIdForConfigPath(configPath) ?? resolvePaperclipInstanceId();
  const logsCommand = instanceId === "default"
    ? "paperclipai service logs"
    : `paperclipai service logs --instance ${instanceId}`;

  return {
    name: "Server logs",
    status: "pass",
    message: (await isServiceInstalled(instanceId, detect))
      ? `Run \`${logsCommand}\` to read the background service logs`
      : "Written to the standard output of the Paperclip process; `logging.logDir` is not used",
  };
}

async function isServiceInstalled(
  instanceId: string,
  detect: (instanceId: string) => Promise<ServiceManagerDetection>,
): Promise<boolean> {
  if (process.env.PAPERCLIP_SERVICE_MANAGED === "1") return true;
  const detection = await detect(instanceId);
  return detection.supported && (await detection.manager.status()).installed;
}
