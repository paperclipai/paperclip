import type { Command } from "commander";
import {
  addCommonClientOptions,
  handleCommandError,
  printOutput,
  resolveCommandContext,
  type BaseClientOptions,
} from "./common.js";

interface PluginJobPayloadOptions extends BaseClientOptions {
  payloadJson?: string;
}

function jobPath(pluginId: string, jobId: string): string {
  return `/api/plugins/${encodeURIComponent(pluginId)}/jobs/${encodeURIComponent(jobId)}`;
}

function jobCommand(parent: Command, name: string, description: string): Command {
  return parent.command(name).description(description).argument("<pluginId>", "Plugin ID or key").argument("<jobId>", "Job ID");
}

function addPluginJobGet(parent: Command, name: string, description: string, suffix: string): void {
  addCommonClientOptions(jobCommand(parent, name, description).action(async (pluginId: string, jobId: string, opts: BaseClientOptions) => {
    try {
      const ctx = resolveCommandContext(opts);
      printOutput(await ctx.api.get(`${jobPath(pluginId, jobId)}/${suffix}`), { json: ctx.json });
    } catch (err) {
      handleCommandError(err);
    }
  }));
}

function addPluginJobPost(parent: Command, name: string, description: string, suffix: string): void {
  addCommonClientOptions(jobCommand(parent, name, description).option("--payload-json <json>", "JSON payload", "{}").action(async (pluginId: string, jobId: string, opts: PluginJobPayloadOptions) => {
    try {
      const ctx = resolveCommandContext(opts);
      printOutput(await ctx.api.post(`${jobPath(pluginId, jobId)}/${suffix}`, JSON.parse(opts.payloadJson ?? "{}") as unknown), { json: ctx.json });
    } catch (err) {
      handleCommandError(err);
    }
  }));
}

function addPluginJobPatch(parent: Command, name: string, description: string, body: () => Record<string, unknown>): void {
  addCommonClientOptions(jobCommand(parent, name, description).action(async (pluginId: string, jobId: string, opts: BaseClientOptions) => {
    try {
      const ctx = resolveCommandContext(opts);
      printOutput(await ctx.api.patch(jobPath(pluginId, jobId), body()), { json: ctx.json });
    } catch (err) {
      handleCommandError(err);
    }
  }));
}

function addPluginJobSchedule(parent: Command): void {
  addCommonClientOptions(jobCommand(parent, "job:schedule", "Override a plugin job's cron schedule").argument("<cron>", "Cron expression, for example \"*/15 * * * *\"").action(async (pluginId: string, jobId: string, cron: string, opts: BaseClientOptions) => {
    try {
      const ctx = resolveCommandContext(opts);
      printOutput(await ctx.api.patch(jobPath(pluginId, jobId), { schedule: cron }), { json: ctx.json });
    } catch (err) {
      handleCommandError(err);
    }
  }));
}

export function registerPluginJobCommands(plugin: Command): void {
  addPluginJobGet(plugin, "job:runs", "List plugin job runs", "runs");
  addPluginJobPost(plugin, "job:trigger", "Trigger a plugin job", "trigger");
  addPluginJobSchedule(plugin);
  addPluginJobPatch(plugin, "job:pause", "Pause a plugin job until resumed", () => ({ paused: true }));
  addPluginJobPatch(plugin, "job:resume", "Resume an operator-paused plugin job", () => ({ paused: false }));
  addPluginJobPatch(plugin, "job:reset", "Reset a plugin job to its manifest schedule and resume it", () => ({ reset: true }));
}
