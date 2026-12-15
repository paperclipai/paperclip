/**
 * PluginJobCoordinator — bridges the plugin lifecycle manager with the
 * job scheduler and job store.
 *
 * This service listens to lifecycle events and performs the corresponding
 * scheduler and job store operations:
 *
 * - **plugin.loaded** → sync job declarations from manifest, then register
 *   the plugin with the scheduler (computes `nextRunAt` for active jobs).
 *
 * - **plugin.disabled / plugin.unloaded** → unregister the plugin from the
 *   scheduler (cancels in-flight runs, clears tracking state).
 *
 * ## Why a separate coordinator?
 *
 * The lifecycle manager, scheduler, and job store are independent services
 * with clean single-responsibility boundaries. The coordinator provides
 * the "glue" between them without adding coupling. This pattern is used
 * throughout Paperclip (e.g. heartbeat service coordinates timers + runs).
 *
 * @see PLUGIN_SPEC.md §17 — Scheduled Jobs
 * @see ./plugin-job-scheduler.ts — Scheduler service
 * @see ./plugin-job-store.ts — Persistence layer
 * @see ./plugin-lifecycle.ts — Plugin state machine
 */

import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import type { PluginJobScheduler } from "./plugin-job-scheduler.js";
import type { PluginJobStore } from "./plugin-job-store.js";
import { pluginRegistryService } from "./plugin-registry.js";
import type { Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  SINGLETON_LEADER_SCOPES,
  type SingletonLeaderScope,
} from "./singleton-leader-lease.js";
import {
  classifyBackgroundDutyTopology,
  resolvePaperclipProcessRole,
  type PaperclipProcessRole,
} from "./plugin-worker-topology.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Optional singleton leader guard used in multi-worker deployments so only one
 * worker syncs/registers scheduled plugin jobs and dispatches due cron ticks.
 *
 * `SingletonLeaderElector` returned by `createSingletonLeaderElector` satisfies
 * this interface directly.
 */
export interface PluginJobLeaderGuard {
  withSingletonLeadership<T>(
    scope: SingletonLeaderScope,
    fn: () => Promise<T>,
  ): Promise<
    | { acquired: true; value: T }
    | { acquired: false; reason?: string }
  >;
  isLeader?(scope: SingletonLeaderScope): Promise<boolean> | boolean;
}

export interface PluginJobLeadershipSyncResult {
  isLeader: boolean;
  registeredCount: number;
  unregisteredCount: number;
}

/**
 * Options for creating a PluginJobCoordinator.
 */
export interface PluginJobCoordinatorOptions {
  /** Drizzle database instance. */
  db: Db;
  /** The plugin lifecycle manager to listen to. */
  lifecycle: PluginLifecycleManager;
  /** The job scheduler to register/unregister plugins with. */
  scheduler: PluginJobScheduler;
  /** The job store for syncing declarations. */
  jobStore: PluginJobStore;
  /**
   * Optional singleton leader guard for multi-worker deployments.
   * When omitted, all loaded plugins sync and register directly (100%
   * backwards-compatible standalone `N=1` behavior).
   */
  leaderGuard?: PluginJobLeaderGuard;
  /** Singleton leader scope name (defaults to `"plugin_scheduled_jobs"`). */
  leaderScope?: SingletonLeaderScope;
  /**
   * Process role override (`"all" | "web" | "worker"`). Defaults to
   * `resolvePaperclipProcessRole()` (`"all"` when `PAPERCLIP_PROCESS_ROLE` is unset).
   * When `"web"`, scheduled job coordination is skipped (`web_metadata_only`).
   */
  processRole?: PaperclipProcessRole;
  /** Optional lookup seam for tests; defaults to `pluginRegistryService(db).getById`. */
  getPluginById?: (
    pluginId: string,
  ) => Promise<{ manifestJson?: PaperclipPluginManifestV1 | null } | null>;
}

/**
 * The public interface of the job coordinator.
 */
export interface PluginJobCoordinator {
  /**
   * Start listening to lifecycle events.
   *
   * This wires up the `plugin.loaded`, `plugin.disabled`, and
   * `plugin.unloaded` event handlers.
   */
  start(): void;

  /**
   * Stop listening to lifecycle events.
   *
   * Removes all event subscriptions added by `start()`.
   */
  stop(): void;

  /**
   * Event-driven leadership reconciliation for multi-worker failover/demotion.
   * Registers known loaded plugins when this worker becomes the singleton
   * leader and unregisters them when leadership moves elsewhere. Issues zero
   * background timers.
   */
  syncLeadership(): Promise<PluginJobLeadershipSyncResult>;

  /**
   * Resolves once all currently queued lifecycle/leadership operations have
   * settled.
   */
  flush(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Create a PluginJobCoordinator.
 *
 * @example
 * ```ts
 * const coordinator = createPluginJobCoordinator({
 *   db,
 *   lifecycle,
 *   scheduler,
 *   jobStore,
 * });
 *
 * // Start listening to lifecycle events
 * coordinator.start();
 *
 * // On server shutdown
 * coordinator.stop();
 * ```
 */
export function createPluginJobCoordinator(
  options: PluginJobCoordinatorOptions,
): PluginJobCoordinator {
  const { db, lifecycle, scheduler, jobStore, leaderGuard } = options;
  const leaderScope: SingletonLeaderScope =
    options.leaderScope ?? SINGLETON_LEADER_SCOPES.pluginScheduledJobs;
  const processRole = options.processRole ?? resolvePaperclipProcessRole();
  const dutyTopology = classifyBackgroundDutyTopology("plugin_scheduled_jobs", {
    role: processRole,
  });
  const log = logger.child({ service: "plugin-job-coordinator" });
  const registry = options.getPluginById ? null : pluginRegistryService(db);
  const getPluginById =
    options.getPluginById ?? ((pluginId: string) => registry!.getById(pluginId));

  // Track loaded plugins and local scheduler registrations for failover/demotion
  // and to prevent stale async `plugin.loaded` handlers from registering a
  // plugin that was disabled, unloaded, or stopped while awaiting leadership.
  const knownPlugins = new Map<string, { pluginId: string; pluginKey: string; generation: number }>();
  const registeredPlugins = new Set<string>();
  const pluginGenerations = new Map<string, number>();
  let attached = false;
  let operationQueue: Promise<void> = Promise.resolve();

  function bumpGeneration(pluginId: string): number {
    const next = (pluginGenerations.get(pluginId) ?? 0) + 1;
    pluginGenerations.set(pluginId, next);
    return next;
  }

  function isCurrentGeneration(pluginId: string, generation: number): boolean {
    return attached && pluginGenerations.get(pluginId) === generation;
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = operationQueue.then(work);
    operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function syncAndRegisterPlugin(
    payload: { pluginId: string; pluginKey: string },
    generation: number,
  ): Promise<boolean> {
    const { pluginId, pluginKey } = payload;
    if (!dutyTopology.shouldRun) {
      log.debug(
        { pluginId, pluginKey, processRole },
        "skipping plugin job sync/registration on web_metadata_only process role",
      );
      return false;
    }

    if (!isCurrentGeneration(pluginId, generation)) return false;

    if (leaderGuard?.isLeader) {
      const eligible = await leaderGuard.isLeader(leaderScope);
      if (!eligible) {
        log.debug(
          { pluginId, pluginKey, leaderScope },
          "skipping plugin job registration on non-leader worker",
        );
        return false;
      }
    }

    if (!isCurrentGeneration(pluginId, generation)) return false;

    const plugin = await getPluginById(pluginId);
    if (!plugin?.manifestJson) {
      log.warn({ pluginId, pluginKey }, "plugin loaded but no manifest found — skipping job sync");
      return false;
    }
    if (!isCurrentGeneration(pluginId, generation)) return false;

    const manifest = plugin.manifestJson;
    const jobDeclarations = manifest.jobs ?? [];

    const executeSyncAndRegister = async (): Promise<boolean> => {
      if (!isCurrentGeneration(pluginId, generation)) return false;
      if (jobDeclarations.length > 0) {
        log.info(
          { pluginId, pluginKey, jobCount: jobDeclarations.length },
          "syncing job declarations from manifest",
        );
      }
      await jobStore.syncJobDeclarations(pluginId, jobDeclarations);
      if (!isCurrentGeneration(pluginId, generation)) return false;
      await scheduler.registerPlugin(pluginId);
      registeredPlugins.add(pluginId);
      return true;
    };

    if (!leaderGuard) {
      return executeSyncAndRegister();
    }

    const guarded = await leaderGuard.withSingletonLeadership(
      leaderScope,
      executeSyncAndRegister,
    );
    if (!guarded.acquired) {
      log.debug(
        { pluginId, pluginKey, leaderScope, reason: guarded.reason },
        "plugin job registration skipped because singleton leadership was not acquired",
      );
      return false;
    }
    return guarded.value;
  }

  // -----------------------------------------------------------------------
  // Event handlers
  // -----------------------------------------------------------------------

  /**
   * When a plugin is loaded (transitions to `ready`):
   * 1. Look up the manifest from the registry
   * 2. Sync job declarations from the manifest into the DB
   * 3. Register the plugin with the scheduler (computes nextRunAt)
   */
  async function onPluginLoaded(
    payload: { pluginId: string; pluginKey: string },
    generation: number,
  ): Promise<void> {
    const { pluginId, pluginKey } = payload;
    log.info({ pluginId, pluginKey }, "plugin loaded — syncing jobs and registering with scheduler");

    try {
      await syncAndRegisterPlugin(payload, generation);
    } catch (err) {
      log.error(
        {
          pluginId,
          pluginKey,
          err: err instanceof Error ? err.message : String(err),
        },
        "failed to sync jobs or register plugin with scheduler",
      );
    }
  }

  /**
   * When a plugin is disabled (transitions to `error` with "disabled by
   * operator" or genuine error): unregister from the scheduler.
   */
  async function onPluginDisabled(payload: {
    pluginId: string;
    pluginKey: string;
    reason?: string;
  }): Promise<void> {
    const { pluginId, pluginKey, reason } = payload;
    log.info(
      { pluginId, pluginKey, reason },
      "plugin disabled — unregistering from scheduler",
    );

    try {
      const wasRegistered = registeredPlugins.delete(pluginId);
      if (!leaderGuard || wasRegistered) {
        await scheduler.unregisterPlugin(pluginId);
      }
    } catch (err) {
      log.error(
        {
          pluginId,
          pluginKey,
          err: err instanceof Error ? err.message : String(err),
        },
        "failed to unregister plugin from scheduler",
      );
    }
  }

  /**
   * When a plugin is unloaded (uninstalled): unregister from the scheduler.
   */
  async function onPluginUnloaded(payload: {
    pluginId: string;
    pluginKey: string;
    removeData: boolean;
  }): Promise<void> {
    const { pluginId, pluginKey, removeData } = payload;
    log.info(
      { pluginId, pluginKey, removeData },
      "plugin unloaded — unregistering from scheduler",
    );

    try {
      const wasRegistered = registeredPlugins.delete(pluginId);
      if (!leaderGuard || wasRegistered) {
        await scheduler.unregisterPlugin(pluginId);
      }

      // If data is being purged, also delete all job definitions and runs
      if (removeData && dutyTopology.shouldRun) {
        log.info({ pluginId, pluginKey }, "purging job data for uninstalled plugin");
        if (leaderGuard) {
          await leaderGuard.withSingletonLeadership(leaderScope, async () => {
            await jobStore.deleteAllJobs(pluginId);
          });
        } else {
          await jobStore.deleteAllJobs(pluginId);
        }
      }
    } catch (err) {
      log.error(
        {
          pluginId,
          pluginKey,
          err: err instanceof Error ? err.message : String(err),
        },
        "failed to unregister plugin from scheduler during unload",
      );
    }
  }

  async function syncLeadershipImpl(): Promise<PluginJobLeadershipSyncResult> {
    if (!attached || !dutyTopology.shouldRun) {
      return { isLeader: false, registeredCount: 0, unregisteredCount: 0 };
    }

    const eligible = leaderGuard?.isLeader
      ? await leaderGuard.isLeader(leaderScope)
      : true;

    if (!eligible) {
      let unregisteredCount = 0;
      for (const pluginId of [...registeredPlugins]) {
        try {
          await scheduler.unregisterPlugin(pluginId);
          registeredPlugins.delete(pluginId);
          unregisteredCount += 1;
        } catch (err) {
          log.error(
            {
              pluginId,
              err: err instanceof Error ? err.message : String(err),
            },
            "failed to unregister plugin from scheduler during leadership demotion",
          );
        }
      }
      return { isLeader: false, registeredCount: 0, unregisteredCount };
    }

    let registeredCount = 0;
    for (const entry of knownPlugins.values()) {
      if (registeredPlugins.has(entry.pluginId)) continue;
      try {
        const registered = await syncAndRegisterPlugin(
          { pluginId: entry.pluginId, pluginKey: entry.pluginKey },
          entry.generation,
        );
        if (registered) registeredCount += 1;
      } catch (err) {
        log.error(
          {
            pluginId: entry.pluginId,
            pluginKey: entry.pluginKey,
            err: err instanceof Error ? err.message : String(err),
          },
          "failed to register plugin with scheduler during leadership promotion",
        );
      }
    }

    return { isLeader: true, registeredCount, unregisteredCount: 0 };
  }

  // -----------------------------------------------------------------------
  // State
  // -----------------------------------------------------------------------

  // We need stable references for on/off since the lifecycle manager
  // uses them for matching. We wrap the async handlers in sync wrappers
  // that fire-and-forget (swallowing unhandled rejections via the try/catch
  // inside each handler).
  const boundOnLoaded = (payload: { pluginId: string; pluginKey: string }) => {
    const generation = bumpGeneration(payload.pluginId);
    knownPlugins.set(payload.pluginId, {
      pluginId: payload.pluginId,
      pluginKey: payload.pluginKey,
      generation,
    });
    void enqueue(() => onPluginLoaded(payload, generation));
  };
  const boundOnDisabled = (payload: { pluginId: string; pluginKey: string; reason?: string }) => {
    bumpGeneration(payload.pluginId);
    knownPlugins.delete(payload.pluginId);
    void enqueue(() => onPluginDisabled(payload));
  };
  const boundOnUnloaded = (payload: { pluginId: string; pluginKey: string; removeData: boolean }) => {
    bumpGeneration(payload.pluginId);
    knownPlugins.delete(payload.pluginId);
    void enqueue(() => onPluginUnloaded(payload));
  };

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  return {
    start(): void {
      if (attached) return;
      attached = true;

      lifecycle.on("plugin.loaded", boundOnLoaded);
      lifecycle.on("plugin.disabled", boundOnDisabled);
      lifecycle.on("plugin.unloaded", boundOnUnloaded);

      log.info(
        { processRole, leaderGated: Boolean(leaderGuard) },
        "plugin job coordinator started — listening to lifecycle events",
      );
    },

    stop(): void {
      if (!attached) return;
      attached = false;
      for (const pluginId of knownPlugins.keys()) {
        bumpGeneration(pluginId);
      }
      knownPlugins.clear();
      registeredPlugins.clear();

      lifecycle.off("plugin.loaded", boundOnLoaded);
      lifecycle.off("plugin.disabled", boundOnDisabled);
      lifecycle.off("plugin.unloaded", boundOnUnloaded);

      log.info("plugin job coordinator stopped");
    },

    syncLeadership(): Promise<PluginJobLeadershipSyncResult> {
      return enqueue(() => syncLeadershipImpl());
    },

    flush(): Promise<void> {
      return operationQueue;
    },
  };
}
