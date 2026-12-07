import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
  PluginLoginPtyCloseParams,
  PluginLoginPtyCloseResult,
  PluginLoginPtyInputParams,
  PluginLoginPtyOpenParams,
  PluginLoginPtyOpenResult,
  PluginLoginPtyStopParams,
} from "@paperclipai/plugin-sdk";
import type {
  PluginDuplexChannelCloseParams,
  PluginDuplexChannelCloseResult,
  PluginDuplexChannelOpenParams,
  PluginDuplexChannelOpenResult,
  PluginDuplexChannelStopParams,
  PluginDuplexChannelWriteParams,
} from "@paperclipai/plugin-sdk/protocol";
import { Box } from "@upstash/box";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_WORKSPACE,
  SIZES,
  UpstashBoxDriverConfig,
  acquireBox,
  bindHost,
  boxes,
  checkFailedCreation,
  createBox,
  destroyBox,
  duplexChannels,
  ensureWorkspace,
  assertLeaseOpen,
  isLeaseClosed,
  RESUME_LOCK_WAIT_MS,
  closeLease,
  requireWorkspacePin,
  reopenLease,
  ephemeralStopError,
  formatErrorMessage,
  getBox,
  isEphemeral,
  leaseContexts,
  leaseMetadata,
  lockOf,
  loginLeaseContext,
  loginPtys,
  parseDriverConfig,
  parseOptionalString,
  pauseBox,
  statusOf,
} from "./core.js";
import { assertNotUnsafe, ensureRunning, executeInBox } from "./execute.js";
import { extraHooks } from "./extra-hooks.js";

async function releaseLease(
  config: UpstashBoxDriverConfig,
  boxId: string,
  params: PluginEnvironmentReleaseLeaseParams,
): Promise<PluginEnvironmentTerminationReceipt> {
  if (isEphemeral(boxId, params.leaseMetadata)) {
    // An ephemeral box cannot pause, so it can't be stopped and retained.
    if (params.resourceDisposition === "stop_and_retain") throw ephemeralStopError(boxId);
    return await destroyBox(config, boxId);
  }
  if (params.resourceDisposition === "stop_and_retain") {
    // A failed stop must throw, never fall back to delete.
    return await pauseBox(config, boxId);
  }
  if (config.reuseLease) {
    try {
      return await pauseBox(config, boxId);
    } catch (error) {
      console.warn(`Failed to pause Upstash Box ${boxId} for reuse: ${formatErrorMessage(error)}. Deleting it instead.`);
      return await destroyBox(config, boxId);
    }
  }
  return await destroyBox(config, boxId);
}

/** Closes the lease to new work once its release, stop or destroy has succeeded. */
async function closingLease<T>(boxId: string, termination: Promise<T>): Promise<T> {
  const receipt = await termination;
  closeLease(boxId);
  return receipt;
}

const plugin = definePlugin({
  async setup(ctx) {
    bindHost(ctx);
    ctx.logger.info("Upstash Box sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "Upstash Box sandbox provider plugin healthy" };
  },

  async onShutdown() {
    loginPtys.closeAll();
    duplexChannels.closeAll();
    boxes.clear();
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const raw = params.config;
    const config = parseDriverConfig(raw);
    const errors: string[] = [];
    if (raw.timeoutMs != null && raw.timeoutMs !== "" && !Number.isFinite(Number(raw.timeoutMs))) {
      errors.push("timeoutMs must be a number of milliseconds.");
    } else if (config.timeoutMs < 1 || config.timeoutMs > 86_400_000) {
      errors.push("timeoutMs must be between 1 and 86400000.");
    }
    if (!SIZES.includes(config.size)) errors.push("size must be small, medium or large.");
    if (!config.apiKey && !(process.env.UPSTASH_BOX_API_KEY?.trim())) {
      errors.push("Upstash Box environments require an API key in config or UPSTASH_BOX_API_KEY.");
    }
    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, normalizedConfig: { ...config } };
  },

  async onEnvironmentProbe(params: PluginEnvironmentProbeParams): Promise<PluginEnvironmentProbeResult> {
    const config = parseDriverConfig(params.config);
    const configMetadata = { provider: "upstash-box", snapshot: config.snapshot, size: config.size, reuseLease: config.reuseLease };
    let box: Box | null = null;
    let result: PluginEnvironmentProbeResult;
    try {
      const probeOwner = `pc-probe-${randomUUID().slice(0, 8)}`;
      ({ box } = await createBox(config, `${config.namePrefix}-probe-${randomUUID().slice(0, 8)}`, ["paperclip", probeOwner], probeOwner));
      const node = await box.exec.command("node -v");
      if (node.exitCode !== 0) throw new Error(`node is not available: ${node.stderr.trim()}`);
      await ensureWorkspace(box, DEFAULT_WORKSPACE);
      result = {
        ok: true,
        summary: `Connected to Upstash Box ${box.id} (node ${node.stdout.trim()}).`,
        metadata: { ...configMetadata, boxId: box.id, remoteCwd: DEFAULT_WORKSPACE },
      };
    } catch (error) {
      result = { ok: false, summary: "Upstash Box environment probe failed.", metadata: { ...configMetadata, error: formatErrorMessage(error) } };
    }
    if (!box) return result;
    try {
      await destroyBox(config, box.id);
      return result;
    } catch (error) {
      return {
        ok: false,
        summary: `Upstash Box environment probe could not delete its box ${box.id}.`,
        metadata: { ...result.metadata, boxId: box.id, cleanupError: formatErrorMessage(error) },
      };
    }
  },

  async onEnvironmentAcquireLease(params: PluginEnvironmentAcquireLeaseParams): Promise<PluginEnvironmentLease> {
    // requestedExpiresAt (a login session) gets an ephemeral box, which Upstash
    // Box deletes at its expiry, set a few seconds before the deadline.
    return await acquireBox(parseDriverConfig(params.config), {
      companyId: params.companyId,
      environmentId: params.environmentId,
      runId: params.runId,
      requestedCwd: params.requestedCwd,
      requestedExpiresAt: params.requestedExpiresAt,
    });
  },

  async onEnvironmentResumeLease(params: PluginEnvironmentResumeLeaseParams): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    const status = await statusOf(config, params.providerLeaseId);
    // Expired tells Paperclip the box is gone, so it may replace the lease.
    // Only a box Upstash reports deleted (or no longer finds) is gone; one in
    // an error state still exists, and its files may be recoverable.
    if (status === null || status === "deleted") {
      return { providerLeaseId: null, metadata: { expired: true } };
    }
    if (status === "error") {
      throw new Error(`Upstash Box ${params.providerLeaseId} is in an error state, so the lease cannot be resumed. The box is kept.`);
    }
    // Exclusive, so two resumes (or a resume and other work) never interleave
    // with the repair below; it waits for running work and never cancels it.
    return await lockOf(params.providerLeaseId).exclusive(async () => {
      // Checked before anything wakes the box.
      const workspacePin = requireWorkspacePin(params.leaseMetadata);
      const box = await getBox(config, params.providerLeaseId);
      const remoteCwd = parseOptionalString(params.leaseMetadata?.remoteCwd) ?? (params.requestedCwd?.trim() || DEFAULT_WORKSPACE);
      // A stopped lease's box must end up paused if this resume fails,
      // whatever woke it (Box also wakes a paused box on any command).
      const wasStopped = isLeaseClosed(box.id);
      let wakeSent = false;
      try {
        // One status read decides the wake, and the rollback below follows
        // from that same decision.
        const status = await statusOf(config, box.id);
        assertNotUnsafe(box.id);
        if (status === "paused") {
          wakeSent = true; // set first: a wake whose answer is lost may still have happened
          await box.resume();
        }
        await ensureWorkspace(box, remoteCwd);
      } catch (error) {
        // The lease stays closed; a box this resume woke must not keep running.
        if (wakeSent || wasStopped) {
          await pauseBox(config, box.id).catch((pauseError) => {
            console.warn(`Upstash Box ${box.id}: a failed resume could not pause the box again: ${formatErrorMessage(pauseError)}`);
          });
        }
        throw error;
      }
      // The pin from acquisition is kept: a workspace swapped for a link during
      // an earlier run must not become the new export boundary.
      leaseContexts.set(box.id, { config, companyId: params.companyId, environmentId: params.environmentId });
      // A resume that succeeded is what admits work on a stopped lease again;
      // one that failed above leaves it closed.
      reopenLease(box.id);
      return { providerLeaseId: box.id, metadata: leaseMetadata({ config, box, remoteCwd, resumedLease: true, workspacePin }) };
    }, false, Number.POSITIVE_INFINITY, RESUME_LOCK_WAIT_MS);
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const boxId = params.providerLeaseId;
    return await lockOf(boxId).exclusive(() => closingLease(boxId, releaseLease(config, boxId, params)), params.cancelActiveWork === true);
  },

  async onEnvironmentStopLease(params: PluginEnvironmentReleaseLeaseParams): Promise<PluginEnvironmentTerminationReceipt> {
    if (!params.providerLeaseId) throw new Error("No provider lease ID available to stop.");
    const boxId = params.providerLeaseId;
    const config = parseDriverConfig(params.config);
    if (isEphemeral(boxId, params.leaseMetadata)) throw ephemeralStopError(boxId);
    return await lockOf(boxId).exclusive(() => closingLease(boxId, pauseBox(config, boxId)), params.cancelActiveWork === true);
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const boxId = params.providerLeaseId;
    if (params.leaseMetadata?.failedCreateCleanup !== undefined) await checkFailedCreation(config, params);
    return await lockOf(boxId).exclusive(() => closingLease(boxId, destroyBox(config, boxId)), params.cancelActiveWork === true);
  },

  async onEnvironmentInspectLease(params: PluginEnvironmentInspectLeaseParams): Promise<PluginEnvironmentLeaseObservation> {
    const config = parseDriverConfig(params.config);
    const status = await statusOf(config, params.providerLeaseId);
    if (status === null || status === "deleted") return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
    if (status === "paused") return { providerLeaseId: params.providerLeaseId, state: "stopped" };
    if (status === "idle" || status === "running" || status === "creating") return { providerLeaseId: params.providerLeaseId, state: "active" };
    return { providerLeaseId: params.providerLeaseId, state: "unknown" };
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const config = parseDriverConfig(params.config);
    const remoteCwd = parseOptionalString(params.lease.metadata?.remoteCwd) ?? params.workspace.remotePath ?? DEFAULT_WORKSPACE;
    if (params.lease.providerLeaseId) {
      const boxId = params.lease.providerLeaseId;
      await lockOf(boxId).shared(async () => {
        assertLeaseOpen(boxId);
        const box = await getBox(config, boxId);
        await ensureRunning(config, box);
        await ensureWorkspace(box, remoteCwd);
      });
    }
    return { cwd: remoteCwd, metadata: { provider: "upstash-box", remoteCwd } };
  },

  async onEnvironmentExecute(params: PluginEnvironmentExecuteParams): Promise<PluginEnvironmentExecuteResult> {
    const boxId = params.lease.providerLeaseId;
    if (!boxId) {
      return { exitCode: 1, timedOut: false, stdout: "", stderr: "No provider lease ID available for execution." };
    }
    const config = parseDriverConfig(params.config);
    return await lockOf(boxId).shared(async (cancel) => executeInBox(config, await getBox(config, boxId), params, cancel));
  },

  ...extraHooks,

  async onLoginPtyOpen(params: PluginLoginPtyOpenParams): Promise<PluginLoginPtyOpenResult> {
    const { config } = loginLeaseContext(params);
    const boxId = params.providerLeaseId;
    // The lock is held only while the terminal opens, so a release does not
    // wait for the whole login. A release closes the box's terminals itself.
    return await lockOf(boxId).shared(async () => {
      assertNotUnsafe(boxId);
      assertLeaseOpen(boxId);
      const box = await getBox(config, boxId);
      await ensureRunning(config, box);
      return await loginPtys.open(box, params);
    });
  },

  async onDuplexChannelOpen(params: PluginDuplexChannelOpenParams): Promise<PluginDuplexChannelOpenResult> {
    const { config } = loginLeaseContext(params);
    const boxId = params.providerLeaseId;
    // Held only while the channel opens; a release closes the box's channels itself.
    return await lockOf(boxId).shared(async () => {
      assertNotUnsafe(boxId);
      assertLeaseOpen(boxId);
      const box = await getBox(config, boxId);
      await ensureRunning(config, box);
      return await duplexChannels.open(box, params);
    });
  },

  async onDuplexChannelWrite(params: PluginDuplexChannelWriteParams): Promise<void> {
    await duplexChannels.write(params);
  },

  async onDuplexChannelStop(params: PluginDuplexChannelStopParams): Promise<void> {
    await duplexChannels.stop(params);
  },

  async onDuplexChannelClose(params: PluginDuplexChannelCloseParams): Promise<PluginDuplexChannelCloseResult> {
    return await duplexChannels.close(params);
  },

  async onLoginPtyInput(params: PluginLoginPtyInputParams): Promise<void> {
    await loginPtys.input(params);
  },

  async onLoginPtyStop(params: PluginLoginPtyStopParams): Promise<void> {
    await loginPtys.stop(params);
  },

  async onLoginPtyClose(params: PluginLoginPtyCloseParams): Promise<PluginLoginPtyCloseResult> {
    return await loginPtys.close(params);
  },
});

export default plugin;
