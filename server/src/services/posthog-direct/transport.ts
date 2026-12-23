import type {
  TelemetryOutgoingBatch,
  TelemetrySendResult,
  TelemetryTransport,
} from "@paperclipai/shared/telemetry";
import {
  DEFAULT_ONBOARDING_VARIANT,
  FREE_INFERENCE_ONBOARDING_VARIANT,
  ONBOARDING_FLOW_FLAG_KEY,
  normalizeOnboardingVariant,
  type OnboardingVariant,
} from "@paperclipai/shared";
import {
  cloudTrialInferenceCohort,
  normalizeCloudStackUrl,
  type CloudPostHogConfig,
} from "../cloud-posthog-config.js";
import {
  getResolvedCloudTrialInferenceEnabled,
  getResolvedOnboardingVariant,
  onCloudTrialInferenceCohortChange,
  onOnboardingVariantChange,
} from "../cloud-posthog-cohort.js";
import { onCloudRuntimeIdentityChange } from "../cloud-runtime-identity.js";
import {
  buildCloudDirectEvent,
  buildPostHogDirectEvent,
  buildWorkspaceStartedEvent,
  POSTHOG_WORKSPACE_GROUP_TYPE,
  type PostHogDirectEvent,
} from "./event-shape.js";
import { capturePostHogEventContext, type PostHogEventContext } from "./request-context.js";

const POSTHOG_SHUTDOWN_TIMEOUT_MS = 3_000;

/** The slice of the posthog-node client this transport uses. */
export type PostHogNodeClient = {
  capture(message: {
    distinctId: string;
    event: string;
    properties?: Record<string, unknown>;
    timestamp?: Date;
    uuid?: string;
    groups?: Record<string, string>;
    disableGeoip?: boolean;
    sendFeatureFlags?: boolean;
  }): void;
  groupIdentify(message: {
    groupType: string;
    groupKey: string;
    properties?: Record<string, unknown>;
    disableGeoip?: boolean;
  }): void;
  flush(): Promise<void>;
  shutdown(shutdownTimeoutMs?: number): Promise<void> | void;
};

export type PostHogNodeFactory = (config: CloudPostHogConfig) => Promise<PostHogNodeClient>;

/**
 * Loads posthog-node only when a Cloud stack actually sends. A self-hosted
 * server never reaches this function, so it never loads the package.
 */
export const loadPostHogNode: PostHogNodeFactory = async (config) => {
  const { PostHog } = await import("posthog-node");
  return new PostHog(config.token, {
    host: config.host,
    // The telemetry client already batches; send each flushed batch promptly.
    flushAt: 50,
    flushInterval: 10_000,
    disableGeoip: true,
  }) as unknown as PostHogNodeClient;
};

export type WorkspaceStartup = {
  stackSlug: string | null;
  primaryHost: string | null;
  app: string;
  schemaVersion: string;
  version: string;
  installId: string;
  /**
   * sha256 hex of the raw install id: the same canonical install_id the
   * telemetry backend computes. Not secret. An offline operator job derives
   * the pre-switch PostHog id from it, so history stays joinable. Sent only on
   * `cloud.workspace_started`, never on the group or on ordinary events.
   */
  installHash: string;
};

export type PostHogDirectTransport = TelemetryTransport & {
  /** Whether the stack has the Cloud starter-inference experiment enabled. */
  readonly cloudTrialInferenceEnabled: boolean;
  /** Active onboarding experiment variant ("baseline", "free_inference_1", etc.). */
  readonly onboardingVariant: OnboardingVariant;
  /** Syncs the resolved instance setting (including staging overrides) into all future events. */
  setCloudTrialInferenceEnabled(enabled: boolean): void;
  /** Syncs the resolved onboarding variant into all future events and workspace group. */
  setOnboardingVariant(variant: OnboardingVariant): void;
  /** Sends `$groupidentify` and `cloud.workspace_started` for this start. */
  announceWorkspace(startup: WorkspaceStartup): Promise<void>;
  /** Captures a Cloud-only direct PostHog event (not in the self-hosted collector contract). */
  captureCloudEvent(input: {
    event: string;
    occurredAt?: string;
    properties?: Record<string, unknown>;
    contextOverride?: Omit<Partial<PostHogEventContext>, "companyId"> & {
      companyId?: string | null;
    };
    setOncePersonProperties?: Record<string, unknown>;
  }): Promise<void>;
  shutdown(): Promise<void>;
};

export function createPostHogDirectTransport(
  config: CloudPostHogConfig,
  options: { factory?: PostHogNodeFactory; now?: () => Date } = {},
): PostHogDirectTransport {
  const factory = options.factory ?? loadPostHogNode;
  const now = options.now ?? (() => new Date());
  let clientPromise: Promise<PostHogNodeClient> | null = null;
  let pendingAnnouncement: { startup: WorkspaceStartup; occurredAt: string } | null = null;
  let announcedCohort: boolean | null = null;
  let announcedVariant: OnboardingVariant | null = null;
  let announcedVariantResolved = false;
  let announcedIdentity: { stackSlug: string | null; primaryHost: string | null; stackUrl: string | null } | null = null;
  let latestIdentity: { stackSlug: string; primaryHost: string; stackUrl: string } | null = null;
  let explicitCloudTrialInferenceEnabled: boolean | null = null;
  let explicitOnboardingVariant: OnboardingVariant | null = null;
  const configuredStackUrl = normalizeCloudStackUrl(config.stackUrl);

  const activeStackUrl = (fallbackPrimaryHost?: string | null): string | null =>
    latestIdentity?.stackUrl ??
    configuredStackUrl ??
    normalizeCloudStackUrl(fallbackPrimaryHost ?? announcedIdentity?.primaryHost) ??
    null;

  const effectiveCloudTrialInferenceEnabled = (): boolean =>
    explicitCloudTrialInferenceEnabled ??
    getResolvedCloudTrialInferenceEnabled() ??
    config.cloudTrialInferenceEnabled;

  const isVariantResolved = (): boolean =>
    explicitOnboardingVariant !== null ||
    getResolvedOnboardingVariant() !== null ||
    config.onboardingVariantResolved === true;

  const effectiveOnboardingVariant = (): OnboardingVariant => {
    if (explicitOnboardingVariant !== null) return explicitOnboardingVariant;
    const resolved = getResolvedOnboardingVariant();
    if (resolved !== null) return resolved;
    if (typeof config.onboardingVariant === "string" && config.onboardingVariant.trim()) {
      return normalizeOnboardingVariant(config.onboardingVariant);
    }
    return effectiveCloudTrialInferenceEnabled()
      ? FREE_INFERENCE_ONBOARDING_VARIANT
      : DEFAULT_ONBOARDING_VARIANT;
  };

  const captureWorkspaceGroupIdentify = (
    client: PostHogNodeClient,
    groupKey: string,
    groupSet: Record<string, unknown>,
    variant: OnboardingVariant,
    includeSetOnce: boolean,
  ) => {
    // Emit `$groupidentify` via `capture` so `$group_set_once` sits at the
    // top level of the event properties (PostHog's `groupIdentify()` helper
    // wraps all `properties` inside `$group_set`). Only include
    // `$group_set_once.initial_onboarding_variant` once the stack's assigned
    // variant is actually resolved so warm-pool boot never locks `"baseline"`.
    client.capture({
      distinctId: `$groups_${POSTHOG_WORKSPACE_GROUP_TYPE}_${groupKey}`,
      event: "$groupidentify",
      disableGeoip: true,
      sendFeatureFlags: false,
      properties: {
        $group_type: POSTHOG_WORKSPACE_GROUP_TYPE,
        $group_key: groupKey,
        $group_set: groupSet,
        ...(includeSetOnce
          ? {
              $group_set_once: {
                initial_onboarding_variant: variant,
                onboarding_variant: variant,
              },
            }
          : {}),
        $process_person_profile: false,
      },
    });
  };

  const syncWorkspaceGroupCohort = (enabled: boolean, variant: OnboardingVariant, resolved: boolean) => {
    if (
      announcedCohort === null ||
      (announcedCohort === enabled &&
        announcedVariant === variant &&
        announcedVariantResolved === resolved) ||
      !clientPromise
    ) {
      return;
    }
    announcedCohort = enabled;
    announcedVariant = variant;
    announcedVariantResolved = resolved;
    void clientPromise
      .then((client) => {
        captureWorkspaceGroupIdentify(
          client,
          config.stackId,
          {
            environment: config.environment,
            cloud_trial_inference_enabled: enabled,
            cloud_trial_inference_cohort: cloudTrialInferenceCohort(enabled),
            onboarding_variant: variant,
            [`$feature/${ONBOARDING_FLOW_FLAG_KEY}`]: variant,
          },
          variant,
          resolved,
        );
      })
      .catch(() => {
        // Best-effort analytics must never interrupt settings reads.
      });
  };

  const unsubscribeCohortChange = onCloudTrialInferenceCohortChange((enabled) => {
    if (explicitCloudTrialInferenceEnabled !== null) return;
    syncWorkspaceGroupCohort(enabled, effectiveOnboardingVariant(), isVariantResolved());
  });

  const unsubscribeVariantChange = onOnboardingVariantChange((variant) => {
    if (explicitOnboardingVariant !== null) return;
    syncWorkspaceGroupCohort(effectiveCloudTrialInferenceEnabled(), variant, true);
  });

  const identifyWorkspaceGroup = (
    client: PostHogNodeClient,
    activeConfig: CloudPostHogConfig,
    identity: { stackSlug: string | null; primaryHost: string | null },
  ) => {
    const variant = normalizeOnboardingVariant(
      activeConfig.onboardingVariant ??
        (activeConfig.cloudTrialInferenceEnabled
          ? FREE_INFERENCE_ONBOARDING_VARIANT
          : DEFAULT_ONBOARDING_VARIANT),
    );
    const resolved = activeConfig.onboardingVariantResolved === true;
    captureWorkspaceGroupIdentify(
      client,
      activeConfig.stackId,
      {
        stack_slug: identity.stackSlug,
        primary_host: identity.primaryHost,
        ...(activeConfig.stackUrl ? { stack_url: activeConfig.stackUrl } : {}),
        environment: activeConfig.environment,
        cloud_trial_inference_enabled: activeConfig.cloudTrialInferenceEnabled,
        cloud_trial_inference_cohort: cloudTrialInferenceCohort(activeConfig.cloudTrialInferenceEnabled),
        onboarding_variant: variant,
        [`$feature/${ONBOARDING_FLOW_FLAG_KEY}`]: variant,
      },
      variant,
      resolved,
    );
  };

  const syncWorkspaceGroupIdentity = (
    stackId: string,
    stackSlug: string,
    primaryHost: string,
    stackUrl: string,
  ) => {
    if (stackId !== config.stackId) return;
    // Always record the latest claimed identity so an in-flight or retried
    // startup announcement and future events use it instead of stale warm-pool values.
    latestIdentity = { stackSlug, primaryHost, stackUrl };
    if (
      !announcedIdentity ||
      (announcedIdentity.stackSlug === stackSlug &&
        announcedIdentity.primaryHost === primaryHost &&
        announcedIdentity.stackUrl === stackUrl) ||
      !clientPromise
    ) {
      return;
    }
    announcedIdentity = { stackSlug, primaryHost, stackUrl };
    const activeConfig = currentConfig();
    void clientPromise
      .then(async (client) => {
        identifyWorkspaceGroup(client, activeConfig, { stackSlug, primaryHost });
        await client.flush();
      })
      .catch(() => {
        // Best-effort analytics must never interrupt Cloud runtime identity claims.
      });
  };

  const unsubscribeIdentityChange = onCloudRuntimeIdentityChange((identity) => {
    let primaryHost: string;
    let stackUrl: string;
    try {
      const parsed = new URL(identity.canonicalOrigin);
      primaryHost = parsed.hostname;
      stackUrl = parsed.origin;
    } catch {
      return;
    }
    syncWorkspaceGroupIdentity(identity.stackId, identity.stackSlug, primaryHost, stackUrl);
  });

  const currentConfig = (): CloudPostHogConfig => {
    const enabled = effectiveCloudTrialInferenceEnabled();
    const onboardingVariant = effectiveOnboardingVariant();
    const onboardingVariantResolved = isVariantResolved();
    const stackUrl = activeStackUrl() ?? undefined;
    if (
      enabled === config.cloudTrialInferenceEnabled &&
      onboardingVariant === config.onboardingVariant &&
      onboardingVariantResolved === Boolean(config.onboardingVariantResolved) &&
      stackUrl === config.stackUrl
    ) {
      return config;
    }
    const { stackUrl: _ignoredStackUrl, ...restConfig } = config;
    return {
      ...restConfig,
      ...(stackUrl ? { stackUrl } : {}),
      cloudTrialInferenceEnabled: enabled,
      onboardingVariant,
      onboardingVariantResolved,
    };
  };

  const getClient = () => {
    clientPromise ??= factory(config).catch((error) => {
      clientPromise = null;
      throw error;
    });
    return clientPromise;
  };

  const capture = (client: PostHogNodeClient, message: PostHogDirectEvent) => {
    client.capture({
      distinctId: message.distinct_id,
      event: message.event,
      properties: message.properties,
      timestamp: new Date(message.timestamp),
      uuid: message.uuid,
      // posthog-node rebuilds `$groups` from this option and drops a `$groups`
      // property passed without it.
      groups: { [POSTHOG_WORKSPACE_GROUP_TYPE]: config.stackId },
      disableGeoip: message.disableGeoip,
      sendFeatureFlags: message.sendFeatureFlags,
    });
  };

  // Group properties need PostHog's group analytics add-on. Send them anyway;
  // the history join relies on the plain event below. Both go straight to
  // posthog-node: TelemetryClient.track() accepts only generated contract
  // events, and these are Cloud-only.
  function captureAnnouncement(
    client: PostHogNodeClient,
    { startup, occurredAt }: { startup: WorkspaceStartup; occurredAt: string },
  ) {
    const identity = latestIdentity ?? {
      stackSlug: startup.stackSlug,
      primaryHost: startup.primaryHost,
    };
    announcedIdentity = {
      stackSlug: identity.stackSlug,
      primaryHost: identity.primaryHost,
      stackUrl: activeStackUrl(identity.primaryHost),
    };
    const activeConfig = currentConfig();
    announcedCohort = activeConfig.cloudTrialInferenceEnabled;
    announcedVariant = normalizeOnboardingVariant(activeConfig.onboardingVariant);
    announcedVariantResolved = activeConfig.onboardingVariantResolved === true;
    identifyWorkspaceGroup(client, activeConfig, identity);
    capture(
      client,
      buildWorkspaceStartedEvent(
        { installHash: startup.installHash, occurredAt },
        {
          app: startup.app,
          schemaVersion: startup.schemaVersion,
          installId: startup.installId,
          version: startup.version,
          ingestedAt: occurredAt,
        },
        activeConfig,
      ),
    );
  }

  return {
    get cloudTrialInferenceEnabled() {
      return effectiveCloudTrialInferenceEnabled();
    },

    get onboardingVariant() {
      return effectiveOnboardingVariant();
    },

    setCloudTrialInferenceEnabled(enabled: boolean) {
      explicitCloudTrialInferenceEnabled = enabled;
      syncWorkspaceGroupCohort(enabled, effectiveOnboardingVariant(), isVariantResolved());
    },

    setOnboardingVariant(variant: OnboardingVariant) {
      const normalized = normalizeOnboardingVariant(variant);
      explicitOnboardingVariant = normalized;
      syncWorkspaceGroupCohort(effectiveCloudTrialInferenceEnabled(), normalized, true);
    },

    hashesPrivateRefs: false,

    captureEventContext: () => capturePostHogEventContext(),

    async send(batch: TelemetryOutgoingBatch): Promise<TelemetrySendResult> {
      const activeConfig = currentConfig();
      const meta = {
        app: batch.app,
        schemaVersion: batch.schemaVersion,
        installId: batch.installId,
        version: batch.version,
        ingestedAt: now().toISOString(),
      };
      const messages = batch.events
        .map(({ event, context }) =>
          buildPostHogDirectEvent(event, context as PostHogEventContext | undefined, meta, activeConfig),
        )
        .filter((message): message is PostHogDirectEvent => message !== null);
      if (messages.length === 0) return { kind: "ok" };

      let client: PostHogNodeClient;
      try {
        client = await getClient();
      } catch {
        // The package could not load. Retrying with backoff is safe: nothing
        // was captured yet, so no event can be sent twice.
        return { kind: "network" };
      }
      // A startup announcement that could not load the client goes out with
      // the first batch that can, so the history-join event is not lost.
      if (pendingAnnouncement) {
        const announcement = pendingAnnouncement;
        pendingAnnouncement = null;
        captureAnnouncement(client, announcement);
      }
      for (const message of messages) capture(client, message);
      try {
        await client.flush();
      } catch {
        // posthog-node already retried this request. It keeps events that hit
        // a network failure queued for its next flush and drops ones PostHog
        // rejected, so resending them from here could only duplicate events.
        console.warn(`[telemetry] PostHog flush failed for a batch of ${messages.length} event(s)`);
      }
      return { kind: "ok" };
    },

    async announceWorkspace(startup: WorkspaceStartup): Promise<void> {
      const announcement = { startup, occurredAt: now().toISOString() };
      let client: PostHogNodeClient;
      try {
        client = await getClient();
      } catch (error) {
        pendingAnnouncement = announcement;
        throw error;
      }
      captureAnnouncement(client, announcement);
      await client.flush();
    },

    async captureCloudEvent(input): Promise<void> {
      const reqCtx = capturePostHogEventContext();
      const explicitNullCompany =
        input.contextOverride !== undefined
        && "companyId" in input.contextOverride
        && input.contextOverride.companyId === null;
      const mergedContext: PostHogEventContext | undefined =
        reqCtx || input.contextOverride
          ? {
              ...(reqCtx ?? {}),
              ...(input.contextOverride?.userId ? { userId: input.contextOverride.userId } : {}),
              ...(input.contextOverride?.attributedVia
                ? { attributedVia: input.contextOverride.attributedVia }
                : {}),
              ...(input.contextOverride?.companyId ? { companyId: input.contextOverride.companyId } : {}),
              ...(input.contextOverride?.taskId ? { taskId: input.contextOverride.taskId } : {}),
              ...(input.contextOverride?.runId ? { runId: input.contextOverride.runId } : {}),
              ...(input.contextOverride?.sessionId ? { sessionId: input.contextOverride.sessionId } : {}),
              ...(input.contextOverride?.windowId ? { windowId: input.contextOverride.windowId } : {}),
            }
          : undefined;
      if (mergedContext && explicitNullCompany) {
        delete mergedContext.companyId;
      }
      let client: PostHogNodeClient;
      try {
        client = await getClient();
      } catch {
        return;
      }
      const message = buildCloudDirectEvent(
        {
          event: input.event,
          occurredAt: input.occurredAt ?? now().toISOString(),
          properties: input.properties,
          setOncePersonProperties: input.setOncePersonProperties,
        },
        mergedContext,
        currentConfig(),
      );
      capture(client, message);
      try {
        await client.flush();
      } catch {
        console.warn(`[telemetry] PostHog flush failed for cloud event ${input.event}`);
      }
    },

    async shutdown(): Promise<void> {
      unsubscribeCohortChange();
      unsubscribeVariantChange();
      unsubscribeIdentityChange();
      if (!clientPromise) return;
      const client = await clientPromise.catch(() => null);
      if (!client) return;
      await client.shutdown(POSTHOG_SHUTDOWN_TIMEOUT_MS);
    },
  };
}
