import { invalidateInstanceSettingsCache } from "./services/instance-settings-cache.js";
// Run on a trusted operator host. The adapter accepts one JSON message on stdin
// and exits successfully only after its mail provider has accepted delivery.
import { spawn } from "node:child_process";
import { PLUGIN_NOTICE_CHANNEL } from "./services/delivery-work-notifications.js";
import { createDb } from "@paperclipai/db";
import { deliverAvailablePluginNotifications, type PluginNotice } from "./services/plugin-availability-notifications.js";

const { DATABASE_URL, PAPERCLIP_NOTIFICATION_COMPANY_ID, PAPERCLIP_NOTIFICATION_SENDER } = process.env;
if (!DATABASE_URL || !PAPERCLIP_NOTIFICATION_COMPANY_ID || !PAPERCLIP_NOTIFICATION_SENDER) {
  throw new Error("Set DATABASE_URL, PAPERCLIP_NOTIFICATION_COMPANY_ID and PAPERCLIP_NOTIFICATION_SENDER");
}
function send(command: string, notice: PluginNotice): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], { stdio: ["pipe", "inherit", "inherit"], timeout: 20_000 });
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Notification sender failed")));
    child.stdin.end(JSON.stringify(notice));
  });
}
const db = createDb(DATABASE_URL);
const once = process.argv.includes("--once");
let wake: () => void = () => {};
const signal = () => { invalidateInstanceSettingsCache(); wake(); };
try {
  if (!once) await db.$client.listen(PLUGIN_NOTICE_CHANNEL, signal, signal);
  do {
    const nextChange = new Promise<void>(resolve => { wake = resolve; });
    let retry: ReturnType<typeof setTimeout> | undefined;
    try {
      await deliverAvailablePluginNotifications(db, PAPERCLIP_NOTIFICATION_COMPANY_ID, notice => send(PAPERCLIP_NOTIFICATION_SENDER, notice));
    } catch (error) {
      if (once) throw error;
      console.error("Plugin notification check failed. Retrying in one minute.");
      retry = setTimeout(signal, 60_000);
    }
    if (!once) await nextChange;
    clearTimeout(retry);
  } while (!once);
} finally { await db.$client.end(); }
