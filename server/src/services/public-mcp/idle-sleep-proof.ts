import { readIdleMcpDeviceStatus } from "./idle-device-status.js";
import { getCloudRuntimeIdentity } from "../cloud-runtime-identity.js";
import { readIdleMcpDeviceCutover } from "./idle-device-cutover.js";
import { readIdleMcpClientMirror } from "./idle-client-mirror.js";
import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { readIdleGrokBindings } from "../external-bot-authority.js";
import { instanceSettingsService } from "../instance-settings.js";
import type { PublicMcpConfig } from "./oauth.js";
import type { PublicMcpEvents } from "./events.js";
import {
  readIdleMcpWakeProof,
  type IdleMcpBrokerIdentitySnapshot,
  type IdleMcpWakeProof,
  type IdleMcpInspectionBudget,
} from "./idle-wake-proof.js";
import { readIdleMcpSubscriptionProof, type IdleMcpSubscriptionProof } from "./idle-subscription-proof.js";
import { readIdleMcpEventSchedule, type IdleMcpEventScheduleProof } from "./idle-event-schedule.js";
import { readIdleMcpTransferSchedule } from "./idle-transfer-schedule.js";
import { readIdleMcpAuthorizationHandoffs } from "./idle-authorization-handoffs.js";
import type { IdleDeadlineSnapshot } from "../idle-deadline-types.js";
import { logger } from "../../middleware/logger.js";

const owners = new WeakMap<object, { config: PublicMcpConfig | null; personal: PublicMcpEvents | null; dot: PublicMcpEvents | null; clientMirrorInstanceId?: string | (() => string | undefined) }>();
export function registerIdleMcpOwners(owner: object, services: { config: PublicMcpConfig | null; personal: PublicMcpEvents | null; dot: PublicMcpEvents | null; clientMirrorInstanceId?: string | (() => string | undefined) }) {
  owners.set(owner, services);
  return () => { if (owners.get(owner) === services) owners.delete(owner); };
}
export interface IdleMcpSleepProof {
  ingress: IdleMcpWakeProof;
  subscriptions: IdleMcpSubscriptionProof;
  retries: IdleMcpEventScheduleProof;
  frontDoor: IdleDeadlineSnapshot;
  legacyDevices:IdleDeadlineSnapshot;
  deviceStatus:IdleDeadlineSnapshot;
  transfers: IdleDeadlineSnapshot;
  handoffs: IdleDeadlineSnapshot;
  schedule: IdleDeadlineSnapshot;
  generation: string;
}
let lastReportedFrontDoorHold: string | null = null;
/** Make a sleep hold from an unpublished Cloud front door visible once per state change, not once per idle check. */
function reportFrontDoorHold(frontDoor: IdleDeadlineSnapshot) {
  const state = frontDoor.blocked ? JSON.stringify(Array.isArray(frontDoor.state) ? frontDoor.state[0] : frontDoor.state) : null;
  if (state === lastReportedFrontDoorHold) return;
  lastReportedFrontDoorHold = state;
  if (state !== null) logger.warn({ frontDoorState: JSON.parse(state) }, "Idle sleep is held until the assistant connection front door is published to Paperclip Cloud");
}
export async function readIdleMcpSleepProof(tx: Pick<Db, "select">, owner: object, context: {
  stackId: string; ownerId: string; capabilityGeneration: string; challenge: string; now: number; budget: IdleMcpInspectionBudget;
  brokerIdentitySnapshot?: IdleMcpBrokerIdentitySnapshot;
  grokWake?: boolean;
}) : Promise<IdleMcpSleepProof> {
  const services = owners.get(owner);
  await context.budget.beforeRead();
  const feature = await instanceSettingsService(tx as Db).getExperimentalReadOnly();
  const clientMirrorInstanceId = typeof services?.clientMirrorInstanceId === "function"
    ? services.clientMirrorInstanceId()
    : services?.clientMirrorInstanceId;
  const managedStackId = getCloudRuntimeIdentity()?.stackId;
  const grok = context.grokWake && feature.enableGrokBot && feature.enableOpenAiDot && managedStackId === context.stackId;
  const unsupportedProfiles = (feature.enableGrokBot && !grok) || feature.enableClaudeDuet;
  const frontDoor = await readIdleMcpClientMirror(tx, {
    budget: context.budget, enabled: true, origin: services?.config?.origin, instanceId: clientMirrorInstanceId,
    managedStackId, authorizationOrigin: services?.config?.authorizationOrigin, dotEnabled: feature.enableOpenAiDot, unsupportedProfiles,
  });
  reportFrontDoorHold(frontDoor);
  let grokBindings: Awaited<ReturnType<typeof readIdleGrokBindings>> | undefined;
  if (grok && !frontDoor.blocked) {
    await context.budget.beforeRead();
    grokBindings = await readIdleGrokBindings(tx, () => context.budget.check());
    context.budget.check();
  }
  const ingress = await readIdleMcpWakeProof(tx, { ...context, grokBindings,
    brokerOwner: owner,
    clientMirror:frontDoor.receipt,
    personalResource: services?.config?.resource ?? "", dotResource: services?.config ? services.config.origin + "/mcp/runner" : "",
    discovery: services?.config ? { origin: services.config.origin, authorizationOrigin: services.config.authorizationOrigin ?? services.config.origin,
      profiles: ["personal-mcp", ...(feature.enableOpenAiDot || unsupportedProfiles ? ["dot-mcp" as const] : [])] } : undefined,
    personalEnabled: true, dotEnabled: feature.enableOpenAiDot });
  const absent = { revision: "absent", reconciled: false };
  const personal = services?.personal?.reconciliationSnapshot() ?? absent, dot = services?.dot?.reconciliationSnapshot() ?? absent;
  const personalDestination = services?.personal?.createIdleDestinationInspector();
  const dotDestination = services?.dot?.createIdleDestinationInspector();
  const subscriptions = await readIdleMcpSubscriptionProof(tx, { now: context.now, ingress, personal, dot, budget: context.budget,
    inspectDestination: row => (row.bindingId ? dotDestination : personalDestination)?.(row) ?? Promise.resolve(false) });
  const retries = await readIdleMcpEventSchedule(tx, { now: context.now, coveredGrantIds: ingress.grantIds, personal, dot, budget: context.budget });
  const deviceStatus=await readIdleMcpDeviceStatus(tx,{enabled:true,receipt:frontDoor.receipt,budget:context.budget});
  const legacyDevices=await readIdleMcpDeviceCutover(tx,{...context,brokerOwner:owner,instanceId:clientMirrorInstanceId});
  const transfers = await readIdleMcpTransferSchedule(tx, context);
  const handoffs = await readIdleMcpAuthorizationHandoffs(tx, context);
  const schedule = {
    blocked: frontDoor.blocked || deviceStatus.blocked || legacyDevices.blocked || retries.blocked || transfers.blocked || handoffs.blocked,
    state: [frontDoor.state, deviceStatus.state, legacyDevices.state, retries.state, transfers.state, handoffs.state,
      ...(grokBindings ? [ingress.generation] : [])],
    deadlines: [...legacyDevices.deadlines, ...retries.deadlines, ...transfers.deadlines, ...handoffs.deadlines],
  };
  context.budget.check();
  return { ingress, subscriptions, retries, frontDoor, deviceStatus,legacyDevices, transfers, handoffs, schedule,
    generation: createHash("sha256").update(JSON.stringify([ingress.generation, subscriptions.generation, schedule])).digest("hex") };
}
