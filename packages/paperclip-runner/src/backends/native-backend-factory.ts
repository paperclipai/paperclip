import { RunnerdMuseDriver, type RunnerdMuseDriverOptions } from "../drivers/muse/runnerd-muse-driver.js";
import { RunnerdDotDriver, type RunnerdDotDriverOptions } from "../drivers/dot/runnerd-dot-driver.js";
import { HarnessDriverBackend } from "./harness-driver-backend.js";
import type { NativeExecutionInput } from "../contracts/native-execution.js";
import type { PersistedHarnessSession } from "../contracts/harness-driver.js";
import type {
  NativeSessionBackend,
  PersistedNativeSession,
} from "../contracts/native-session-backend.js";
import type { CodexAppServerTransport } from "../drivers/codex/app-server-transport.js";
import {
  createCodexNativeSessionBackend,
  createRunnerdNativeSessionBackend,
  type CodexNativeSessionBackendOptions,
} from "./codex-native-backend.js";
import {
  createAcpxNativeSessionBackend,
  type AcpxNativeSessionBackendOptions,
} from "./codex-acpx-native-backend.js";
import { createOpenCodeNativeSessionBackend } from "./opencode-native-backend.js";

export interface NativeBackendFactoryOptions extends Omit<
  CodexNativeSessionBackendOptions,
  "transportFactory"
> {
  museRunnerOptions?: Omit<RunnerdMuseDriverOptions, "execution" | "dynamicTools" | "dynamicToolHandler" | "completionFeedback" | "onSpawn">;
  dotRunnerOptions?: Omit<RunnerdDotDriverOptions, "execution" | "dynamicTools" | "dynamicToolHandler" | "completionFeedback" | "onSpawn">;
  codexTransportFactory?: (context?: {
    baseInstructions?: string;
    providerRecoveryPolicy?: PersistedNativeSession["providerRecoveryPolicy"];
    persistedSession?: Pick<
      PersistedHarnessSession,
      | "driverSessionId"
      | "providerSessionId"
      | "providerIdentity"
      | "activeTurnId"
    >;
  }) => CodexAppServerTransport;
  acpxRuntimeDirectory?: string;
  harnessStateDirectory?: string;
  acpxEnvironment?: NodeJS.ProcessEnv;
  acpxManagedCredentialSourcePath?: string;
  acpxDynamicToolHandler?: AcpxNativeSessionBackendOptions["dynamicToolHandler"];
  opencodeRuntimeDirectory?: string;
  opencodeEnvironment?: NodeJS.ProcessEnv;
  opencodeCommand?: string;
}

/**
 * Selects only provider implementations included in this release slice.
 * Persisted contracts for future providers do not make those providers
 * executable before their independently reviewed runtime ships.
 */
export function createNativeSessionBackend(
  input: NativeExecutionInput,
  options: NativeBackendFactoryOptions = {},
): NativeSessionBackend {
  if (input.schema === "paperclip.native-execution-input.v8") {
    if (!options.museRunnerOptions) throw new Error("Muse requires an admitted broker port and Rust Runner authority");
    return new HarnessDriverBackend(new RunnerdMuseDriver({ ...options.museRunnerOptions, execution: input,
      dynamicTools: options.dynamicTools, dynamicToolHandler: options.dynamicToolHandler,
      completionFeedback: options.completionFeedback, onSpawn: options.onSpawn }));
  }
  if (input.schema === "paperclip.native-execution-input.v6") {
    if (!options.dotRunnerOptions) throw new Error("External bots require an admitted broker port and Rust Runner authority");
    return new HarnessDriverBackend(new RunnerdDotDriver({ ...options.dotRunnerOptions, execution: input,
      dynamicTools: options.dynamicTools, dynamicToolHandler: options.dynamicToolHandler,
      completionFeedback: options.completionFeedback, onSpawn: options.onSpawn }));
  }
  if (options.codexTransportFactory) {
    return createRunnerdNativeSessionBackend(input, {
      retainedSystemInstructions: options.retainedSystemInstructions,
      completionFeedback: options.completionFeedback,
      runnerInstanceId: options.runnerInstanceId,
      onSpawn: options.onSpawn,
      dynamicTools: options.dynamicTools,
      dynamicToolHandler: options.dynamicToolHandler,
      environment: options.environment,
      observability: options.observability,
      workingDirectoryAuthority: options.workingDirectoryAuthority,
      transportFactory: options.codexTransportFactory,
    });
  }
  if (input.provider.kind === "opencode") {
    if (!options.opencodeRuntimeDirectory?.trim()) {
      throw new Error(
        "OpenCode native backend requires an instance runtime directory",
      );
    }
    return createOpenCodeNativeSessionBackend(input, {
      completionFeedback: options.completionFeedback,
      runtimeDirectory: options.opencodeRuntimeDirectory,
      ...(options.harnessStateDirectory === undefined ? {} : { harnessStateDirectory: options.harnessStateDirectory }),
      environment: options.opencodeEnvironment,
      command: options.opencodeCommand,
      runnerInstanceId: options.runnerInstanceId,
      onSpawn: options.onSpawn,
      dynamicTools: options.dynamicTools,
      dynamicToolHandler: options.dynamicToolHandler,
    });
  }
  if (input.provider.kind === "acpx") {
    if (!options.acpxRuntimeDirectory?.trim()) {
      throw new Error("ACPX backend requires an instance runtime directory");
    }
    return createAcpxNativeSessionBackend(input, {
      runtimeDirectory: options.acpxRuntimeDirectory,
      ...(options.harnessStateDirectory === undefined ? {} : { harnessStateDirectory: options.harnessStateDirectory }),
      environment: options.acpxEnvironment,
      ...(input.provider.agent === "codex" || input.provider.agent === "grok"
        ? {
            managedCredentialSourcePath:
              options.acpxManagedCredentialSourcePath,
          }
        : {}),
      dynamicTools: options.dynamicTools,
      dynamicToolHandler: options.acpxDynamicToolHandler,
      completionFeedback: options.completionFeedback,
    });
  }
  if (input.provider.kind !== "codex") {
    throw new Error(
      `Native backend for ${input.provider.kind} is not included in the Codex-first runner`,
    );
  }

  return createCodexNativeSessionBackend(input, {
    completionFeedback: options.completionFeedback,
    runnerInstanceId: options.runnerInstanceId,
    onSpawn: options.onSpawn,
    dynamicTools: options.dynamicTools,
    dynamicToolHandler: options.dynamicToolHandler,
    environment: options.environment,
      observability: options.observability,
    workingDirectoryAuthority: options.workingDirectoryAuthority,
    transportFactory: options.codexTransportFactory,
  });
}
