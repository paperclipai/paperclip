import { markReattachAuthenticated } from "../heartbeat/run-admission.js";
import { existsSync } from "node:fs";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import {
  hasSshTunnelSpec,
  parseLoopbackListenerPort,
  resolvePaperclipRunnerTransport,
  type PaperclipRunnerTransport,
} from "@paperclipai/adapter-utils/runner-connectivity";
import { acquireSshRunnerIngress } from "@paperclipai/adapter-utils/ssh-runner-tunnel";
import type { RunnerExecutionDriver } from "../../vendor/paperclip-runner/index.js";
import { registerRunnerPrpAuthority } from "../../realtime/runner-prp-ws.js";
import { connectRunnerPrpIngress } from "../../realtime/runner-prp-outbound.js";
import type { NativeRunTrace } from "./native-run-trace.js";
import type { Db } from "@paperclipai/db";
import { nativeRunnerCheckpointRegistration } from "./native-runner-checkpoint.js";
import { readEnvironmentRunnerIngressFailure, type PluginEnvironmentRunnerIngressFailure } from "@paperclipai/plugin-sdk";
import { logger } from "../../middleware/logger.js";

export class NativeRunnerIngressAcquisitionError extends Error {
  constructor(readonly failure: PluginEnvironmentRunnerIngressFailure) {
    super(`Runner connection endpoint could not be acquired (HTTP ${failure.httpStatus}).`);
    this.name = "NativeRunnerIngressAcquisitionError";
  }
}

type ConnectionRegistration = NonNullable<RunnerExecutionDriver["controlPlaneRegistration"]>;
type RunnerIdentity = Parameters<ConnectionRegistration>[1];

export type RemoteRunnerTransportMode = "listen_ws" | "listen_ws_loopback" | "dial_wss";

export interface NativeRunnerAttachmentContext {
  checkpoint?: Awaited<ReturnType<ConnectionRegistration>>["checkpoint"];
  trace?: NativeRunTrace;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}

export interface NativeRunnerExecutionDriverInput {
  target: AdapterExecutionTarget;
  binding: Omit<Parameters<typeof registerRunnerPrpAuthority>[0], "authority">;
  runnerIngressAuthorized?: boolean;
  runnerPublicUrl?: string | null;
  runnerCaBundlePath?: string | null;
  acquireSshRunnerIngress?: Parameters<typeof resolvePaperclipRunnerTransport>[0]["acquireSshRunnerIngress"];
  sshRunnerRemotePort?: number | null;
  prepareRemote?: (mode: RemoteRunnerTransportMode) => Promise<void>;
  mapCaBundle?: (sourcePath: string) => string | Promise<string>;
  processStarted?: Promise<void>;
  processIdentityReady?: Promise<void>;
  beforeConnect?: (identity: RunnerIdentity, authority: Parameters<ConnectionRegistration>[0]) => Promise<void>;
  controllerPersistence?: { db: Db; bootId: string; authorityRunId?: string | (() => string); onFailure?: (runId: string, leaseOwner: string) => Promise<void> };
  checkpoint?: Awaited<ReturnType<ConnectionRegistration>>["checkpoint"];
  process?: Omit<RunnerExecutionDriver, "controlPlaneRegistration">;
  trace?: NativeRunTrace;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  resolveAttachmentRegistrationContext?: (runId: string) => NativeRunnerAttachmentContext | undefined;
}

async function measureNativeRunnerSpan<T>(
  trace: NativeRunTrace | undefined,
  name: string,
  fn: () => Promise<T>,
  options: { parentName?: string } = {},
): Promise<T> {
  return trace ? trace.measure(name, fn, options) : fn();
}

/**
 * Select the remote runner transport before any artifact is staged or provider
 * endpoint is acquired. Sandbox ingress is available only to a run already
 * authorized by native runtime selection.
 */
export function resolveRemoteRunnerTransportMode(input: {
  target: AdapterExecutionTarget;
  runnerIngressAuthorized: boolean;
  runnerPublicUrl?: string | null;
}): RemoteRunnerTransportMode {
  if (input.target.kind !== "remote") {
    throw new Error("runner_transport_ineligible: remote target is required");
  }
  if (
    input.target.transport === "sandbox" &&
    input.target.effectiveCapabilities?.runnerWebSocketIngress === true
  ) {
    if (!input.runnerIngressAuthorized) {
      throw new Error("runner_ingress_unavailable");
    }
    return "listen_ws";
  }
  if (
    input.target.transport === "ssh" &&
    !input.runnerPublicUrl?.trim() &&
    hasSshTunnelSpec(input.target.spec)
  ) {
    return "listen_ws_loopback";
  }
  return "dial_wss";
}

export function runnerDialsServerListener(input: { target: AdapterExecutionTarget; runnerPublicUrl?: string | null }): boolean {
  return input.target.kind === "local"
    || resolveRemoteRunnerTransportMode({ ...input, runnerIngressAuthorized: true }) === "dial_wss";
}

type RemotePreparation = Pick<NativeRunnerExecutionDriverInput,
  "target" | "runnerIngressAuthorized" | "runnerPublicUrl" | "runnerCaBundlePath" | "acquireSshRunnerIngress" | "prepareRemote"> & { runId: string };

async function resolveOutboundTransport(input: RemotePreparation): Promise<PaperclipRunnerTransport> {
  const transport = await resolvePaperclipRunnerTransport({ target: input.target, runId: input.runId,
    localConnectUrl: "ws://127.0.0.1/unused", runnerPublicUrl: input.runnerPublicUrl,
    runnerCaBundlePath: input.runnerCaBundlePath, runnerIngressAuthorized: input.runnerIngressAuthorized === true,
    acquireSshRunnerIngress: input.acquireSshRunnerIngress ?? acquireSshRunnerIngress });
  if (transport.mode === "direct_outbound" && transport.caBundlePath && !existsSync(transport.caBundlePath)) {
    throw new Error("runner_direct_wss_failed: configured runner CA bundle is unavailable");
  }
  return transport;
}

export async function prepareNativeRemoteRunner(input: RemotePreparation) {
  const mode = resolveRemoteRunnerTransportMode({ target: input.target,
    runnerIngressAuthorized: input.runnerIngressAuthorized === true,
    runnerPublicUrl: input.runnerPublicUrl });
  if (mode === "dial_wss") await resolveOutboundTransport(input);
  if (!input.prepareRemote) throw new Error("runner_remote_preparation_unavailable");
  await input.prepareRemote(mode);
}

/** Built-in environment lifecycle. PRP commands and authentication are shared;
 * only environment preparation, process ownership, and connection routing vary.
 */
export function createNativeRunnerExecutionDriver(input: NativeRunnerExecutionDriverInput): RunnerExecutionDriver {
  let activeSshRemotePort: number | null = input.sshRunnerRemotePort ?? null;
  let activeSshRegistrations = 0;
  return {
    ...input.process,
    onStagedRunAttachment: input.controllerPersistence && input.binding.issueId
      ? async (authority, proof) => {
          // Both journals use the current business lease. Install persistence
          // before staging; endpoint acquisition still belongs to attachment.
          const register = nativeRunnerCheckpointRegistration({ ...input.controllerPersistence!,
            binding: { companyId: input.binding.companyId, issueId: input.binding.issueId!, runId: input.binding.runId },
          });
          // A restored stage already publishes under the target. Its writer
          // must exist before registration flushes that restored revision.
          const identities = authority.store?.state.stagedRunAttachment
            ? [proof.targetIdentity, proof.sourceIdentity] : [proof.sourceIdentity, proof.targetIdentity];
          for (const identity of identities) await register(authority, identity);
        }
      : undefined,
    controlPlaneRegistration: async (authority, attachmentIdentity) => {
      const effectiveRunId = attachmentIdentity?.runId ?? input.binding.runId;
      const attachmentContext = input.resolveAttachmentRegistrationContext?.(effectiveRunId);
      if (input.resolveAttachmentRegistrationContext && effectiveRunId !== input.binding.runId && !attachmentContext) {
        logger.warn(
          {
            initialRunId: input.binding.runId,
            attachedRunId: effectiveRunId,
            sessionId: attachmentIdentity?.normalizedSessionId ?? null,
          },
          "native runner attachment registration context missing; falling back to initial run registration context",
        );
      }
      const effectiveTrace = attachmentContext?.trace ?? input.trace;
      const effectiveOnLog = attachmentContext?.onLog ?? input.onLog;
      const effectiveCheckpoint = attachmentContext?.checkpoint ?? input.checkpoint;
      const registerCheckpointPersistence = () =>
        measureNativeRunnerSpan(effectiveTrace, "runner.checkpoint.register", async () => {
          if (input.controllerPersistence && input.binding.issueId) {
            await nativeRunnerCheckpointRegistration({ ...input.controllerPersistence,
              binding: { companyId: input.binding.companyId, issueId: input.binding.issueId, runId: input.binding.runId },
            })(authority, attachmentIdentity);
          }
        }, { parentName: "runner.session.startup" });
      const registerCheckpoint = async () => {
        await input.beforeConnect?.(attachmentIdentity, authority);
        await registerCheckpointPersistence();
      };
      if (input.target.kind === "local") {
        await registerCheckpoint();
        return measureNativeRunnerSpan(
          effectiveTrace,
          "runner.transport.connect",
          async () => {
            const selectedAtMs = Date.now();
            await effectiveTrace?.record({
              name: "runner.transport.selected",
              parentName: "runner.transport.connect",
              startedAtMs: selectedAtMs,
              endedAtMs: selectedAtMs,
              attributes: {
                mode: "local_loopback",
                connectionOwner: "runnerd",
              },
            });
            await effectiveOnLog?.(
              "stderr",
              "[paperclip-runner] transport mode=local_loopback state=connecting\n",
            );
            const registration = await measureNativeRunnerSpan(
              effectiveTrace,
              "runner.prp.route.register",
              () =>
                registerRunnerPrpAuthority({
                  ...input.binding,
                  runId: effectiveRunId,
                  authority,
                }),
            );
            return {
              ...registration,
              startupFailureCode: "runner_local_connect_failed" as const,
            };
          },
        );
      }

      const requiredMode = input.prepareRemote
        ? resolveRemoteRunnerTransportMode({
            target: input.target,
            runnerIngressAuthorized: input.runnerIngressAuthorized === true,
            runnerPublicUrl: input.runnerPublicUrl,
          })
        : null;
      const overlapListenWs = requiredMode === "listen_ws";
      await input.beforeConnect?.(attachmentIdentity, authority);
      if (!overlapListenWs) {
        await registerCheckpointPersistence();
      }
      return measureNativeRunnerSpan(
        effectiveTrace,
        "runner.transport.connect",
        async () => {
          if (!input.prepareRemote || requiredMode === null) throw new Error("runner_remote_preparation_unavailable");
          let transport: PaperclipRunnerTransport;
          if (requiredMode === "dial_wss") {
            transport = await measureNativeRunnerSpan(
              effectiveTrace,
              "runner.transport.resolve",
              () => resolveOutboundTransport({ ...input, runId: effectiveRunId }),
            );
            await measureNativeRunnerSpan(
              effectiveTrace,
              "runner.artifact.prepare",
              () => input.prepareRemote!(requiredMode),
            );
          } else if (overlapListenWs) {
            const prepareAndAcquireIngress = async (): Promise<PaperclipRunnerTransport> => {
              await measureNativeRunnerSpan(
                effectiveTrace,
                "runner.artifact.prepare",
                () => input.prepareRemote!(requiredMode),
              );
              try {
                return await measureNativeRunnerSpan(
                  effectiveTrace,
                  "runner.ingress.acquire",
                  () =>
                    resolvePaperclipRunnerTransport({
                      target: input.target,
                      runId: effectiveRunId,
                      localConnectUrl: "ws://127.0.0.1/unused",
                      runnerPublicUrl: input.runnerPublicUrl,
                      runnerCaBundlePath: input.runnerCaBundlePath,
                      runnerIngressAuthorized: true,
                      acquireSshRunnerIngress: input.acquireSshRunnerIngress ?? acquireSshRunnerIngress,
                    }),
                );
              } catch (error) {
                const failure = readEnvironmentRunnerIngressFailure(error);
                if (failure) throw new NativeRunnerIngressAcquisitionError(failure);
                throw error;
              }
            };
            const [checkpointResult, transportResult] = await Promise.allSettled([
              registerCheckpointPersistence(),
              prepareAndAcquireIngress(),
            ]);
            if (checkpointResult.status === "rejected") {
              if (
                transportResult.status === "fulfilled" &&
                (transportResult.value.mode === "provider_ingress" || transportResult.value.mode === "ssh_tunnel")
              ) {
                await transportResult.value.ingress.close().catch((closeError) => {
                  logger.warn(
                    {
                      runId: effectiveRunId,
                      mode: transportResult.value.mode,
                      error: closeError instanceof Error ? closeError.message : String(closeError),
                    },
                    "failed to close runner ingress after checkpoint registration failure",
                  );
                });
              }
              throw checkpointResult.reason;
            }
            if (transportResult.status === "rejected") {
              throw transportResult.reason;
            }
            transport = transportResult.value;
          } else {
            await measureNativeRunnerSpan(
              effectiveTrace,
              "runner.artifact.prepare",
              () => input.prepareRemote!(requiredMode),
            );
            try {
              if (requiredMode === "listen_ws_loopback" && activeSshRemotePort === null && input.process?.adoptExistingRunner) {
                const state = await input.process.readRunnerState?.();
                const savedPort = parseLoopbackListenerPort(state?.listenerAddress);
                if (savedPort === null) {
                  throw new Error("runner_ingress_unavailable: adopted SSH runner listener port is unavailable");
                }
                activeSshRemotePort = savedPort;
              }
              transport = await measureNativeRunnerSpan(
                effectiveTrace,
                "runner.ingress.acquire",
                () =>
                  resolvePaperclipRunnerTransport({
                    target: input.target,
                    runId: effectiveRunId,
                    localConnectUrl: "ws://127.0.0.1/unused",
                    runnerPublicUrl: input.runnerPublicUrl,
                    runnerCaBundlePath: input.runnerCaBundlePath,
                    runnerIngressAuthorized: true,
                    acquireSshRunnerIngress: input.acquireSshRunnerIngress ?? acquireSshRunnerIngress,
                    sshRunnerRemotePort: requiredMode === "listen_ws_loopback" ? activeSshRemotePort : undefined,
                  }),
              );
            } catch (error) {
              const failure = readEnvironmentRunnerIngressFailure(error);
              if (failure) throw new NativeRunnerIngressAcquisitionError(failure);
              throw error;
            }
          }

          const selectedAtMs = Date.now();
          await effectiveTrace?.record({
            name: "runner.transport.selected",
            parentName: "runner.transport.connect",
            startedAtMs: selectedAtMs,
            endedAtMs: selectedAtMs,
            attributes: {
              mode: transport.mode,
              connectionOwner:
                transport.mode === "provider_ingress" || transport.mode === "ssh_tunnel"
                  ? "paperclip"
                  : "runnerd",
            },
          });

          await effectiveOnLog?.(
            "stderr",
            `[paperclip-runner] transport mode=${transport.mode} state=connecting\n`,
          );

          if (transport.mode === "direct_outbound") {
            const caBundlePath = transport.caBundlePath && input.mapCaBundle
              ? await input.mapCaBundle(transport.caBundlePath)
              : transport.caBundlePath;
            const inbound = await measureNativeRunnerSpan(
              effectiveTrace,
              "runner.prp.route.register",
              () =>
                registerRunnerPrpAuthority({
                  ...input.binding,
                  runId: effectiveRunId,
                  authority,
                }),
              { parentName: "runner.transport.connect" },
            );
            return {
              connection: {
                mode: "connect" as const,
                connectUrl: transport.connectUrl,
                ...(caBundlePath ? { caBundlePath } : {}),
              },
              startupFailureCode: "runner_direct_wss_failed" as const,
              checkpoint: effectiveCheckpoint,
              ready: input.processStarted || input.processIdentityReady
                ? async () => {
                    if (input.processStarted) await input.processStarted;
                    if (input.processIdentityReady) await input.processIdentityReady;
                  }
                : undefined,
              release: () => inbound.release(),
            };
          }

          if (transport.mode !== "provider_ingress" && transport.mode !== "ssh_tunnel") {
            throw new Error("runner_transport_mode_changed_after_dispatch");
          }
          if (!input.processStarted) {
            await transport.ingress.close();
            throw new Error("runner_process_start_barrier_unavailable");
          }
          const ingressTransport = transport;
          if (ingressTransport.mode === "ssh_tunnel") {
            activeSshRemotePort = ingressTransport.listenPort;
            activeSshRegistrations += 1;
          }
          let released = false;
          let outbound: ReturnType<typeof connectRunnerPrpIngress> | null =
            null;
          let activation: Promise<void> | null = null;
          return {
            connection: {
              mode: "listen" as const,
              listenAddress: ingressTransport.listenAddress,
              listenPort: ingressTransport.listenPort,
              listenPath: ingressTransport.listenPath,
            },
            activate: () => {
              activation = measureNativeRunnerSpan(
                effectiveTrace,
                "runner.transport.activation",
                async () => {
                  await measureNativeRunnerSpan(
                    effectiveTrace,
                    "runner.ingress.wait_for_process",
                    () => input.processStarted!,
                  );
                  outbound = connectRunnerPrpIngress({
                    authority,
                    endpoint: ingressTransport.ingress,
                    onStateChange: (state, failureCode) => {
                      void effectiveOnLog?.(
                        "stderr",
                        `[paperclip-runner] transport mode=${ingressTransport.mode} state=${state}${failureCode ? ` failure=${failureCode}` : ""}\n`,
                      );
                    },
                  });
                },
                { parentName: "runner.session.startup" },
              );
              void activation.catch(() => undefined);
            },
            ready: async () => {
              await measureNativeRunnerSpan(
                effectiveTrace,
                "runner.transport.ready",
                async () => {
                  await activation;
                  if (!outbound)
                    throw new Error("runner_ingress_unavailable");
                  await measureNativeRunnerSpan(
                    effectiveTrace,
                    "runner.prp.authenticate",
                    () => outbound!.ready,
                  );
                  markReattachAuthenticated(effectiveRunId);
                  await input.processIdentityReady;
                },
                { parentName: "runner.session.startup" },
              );
            },
            get failure() {
              return outbound?.failure;
            },
            startupFailureCode: "runner_ingress_unavailable" as const,
            checkpoint: effectiveCheckpoint,
            quiesce: () => { outbound?.quiesce(); },
            release: async (reason) => {
              if (!released) {
                released = true;
                if (ingressTransport.mode === "ssh_tunnel") {
                  activeSshRegistrations = Math.max(0, activeSshRegistrations - 1);
                  if (activeSshRegistrations === 0 && reason !== "detach") {
                    activeSshRemotePort = input.sshRunnerRemotePort ?? null;
                  }
                }
              }
              if (outbound) await outbound.close();
              else await transport.ingress.close();
            },
          };
        },
      );
    },
  };
}
