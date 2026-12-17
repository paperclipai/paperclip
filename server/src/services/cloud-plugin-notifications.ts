import { createHmac } from "node:crypto";
import { isNull } from "drizzle-orm";
import { pluginAvailabilityNotifications, type Db } from "@paperclipai/db";
import { getCloudStackContext } from "./cloud-instance.js";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { deliverAvailablePluginNotifications, type PluginAvailabilityOptions } from "./plugin-availability-notifications.js";

export function registerCloudPluginNotifications(db: Db, coordinator: Parameters<typeof registerDeadlineWork>[0],
  canRun: () => boolean, env = process.env, request = fetch, options?: PluginAvailabilityOptions) {
  const context = getCloudStackContext(env);
  const secret = env.PAPERCLIP_AUTH_SECRET || env.BETTER_AUTH_SECRET;
  if (!context?.primaryHost || !context.cloudOrigin || !secret) return;
  const origin = new URL(context.cloudOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password) throw new Error("Invalid Cloud notification origin");
  const host = context.primaryHost.toLowerCase();
  const capability = createHmac("sha256", secret).update(`paperclip-cloud-plugin-availability-v1\n${host}`).digest("hex");
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.pluginAvailability, {
    canRun, retryMs: 60_000,
    next: async () => null,
    run: async signal => {
      const companies = await db.selectDistinct({ id: pluginAvailabilityNotifications.companyId })
        .from(pluginAvailabilityNotifications).where(isNull(pluginAvailabilityNotifications.sentAt));
      let failed = false;
      for (const company of companies) {
        if (signal.aborted || !canRun()) break;
        try {
          await deliverAvailablePluginNotifications(db, company.id, async notice => {
            const payload = JSON.stringify(notice);
            const signature = createHmac("sha256", capability).update(payload).digest("hex");
            const response = await request(new URL("/v1/tenant/plugin-availability", origin), {
              method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
              headers: { authorization: `Bearer ${signature}`, "x-paperclip-cloud-tenant-host": host, "content-type": "application/json" },
              body: payload,
            });
            if (response.status !== 202) throw new Error(`Cloud notification returned ${response.status}`);
          }, options);
        } catch { failed = true; }
      }
      if (failed) throw new Error("Cloud plugin availability delivery failed");
    },
  });
}
