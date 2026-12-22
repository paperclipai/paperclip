import { createHmac } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { getCloudStackContext } from "./cloud-instance.js";
import type { registerDeadlineWork } from "./deadline-work.js";
import type { PluginAvailabilityOptions } from "./plugin-availability-notifications.js";
import {
  registerPluginAvailabilityDelivery,
  type PluginAvailabilitySender,
} from "./plugin-availability-delivery.js";

/**
 * Build the legacy Cloud HMAC notification sender when Cloud stack environment
 * variables are present, or return `null` on non-Cloud instances.
 */
export function createCloudPluginNotificationSender(
  env = process.env,
  request = fetch,
): PluginAvailabilitySender | null {
  const context = getCloudStackContext(env);
  const secret = env.PAPERCLIP_AUTH_SECRET || env.BETTER_AUTH_SECRET;
  if (!context?.primaryHost || !context.cloudOrigin || !secret) return null;
  const origin = new URL(context.cloudOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password) {
    throw new Error("Invalid Cloud notification origin");
  }
  const host = context.primaryHost.toLowerCase();
  const capability = createHmac("sha256", secret)
    .update(`paperclip-cloud-plugin-availability-v1\n${host}`)
    .digest("hex");
  return async (notice, signal) => {
    const payload = JSON.stringify(notice);
    const signature = createHmac("sha256", capability).update(payload).digest("hex");
    const response = await request(new URL("/v1/tenant/plugin-availability", origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: {
        authorization: `Bearer ${signature}`,
        "x-paperclip-cloud-tenant-host": host,
        "content-type": "application/json",
      },
      body: payload,
    });
    if (response.status !== 202) throw new Error(`Cloud notification returned ${response.status}`);
  };
}

export function registerCloudPluginNotifications(
  db: Db,
  coordinator: Parameters<typeof registerDeadlineWork>[0],
  canRun: () => boolean,
  env = process.env,
  request = fetch,
  options?: PluginAvailabilityOptions,
) {
  const fallbackSend = createCloudPluginNotificationSender(env, request);
  if (!fallbackSend) return;
  return registerPluginAvailabilityDelivery(db, coordinator, canRun, {
    ...options,
    fallbackSend,
  });
}
