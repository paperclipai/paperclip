import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";

let config;

runWorker(definePlugin({
  async setup(ctx) {
    config = ctx.config;
  },
  async onResolveMemberAgentScope({ companyId, userId, activeTeamIds }) {
    const policy = await config.get(companyId);
    if (policy.mode === "error") throw new Error("private provider details");
    if (policy.mode === "timeout") return new Promise(() => {});
    if (policy.mode === "invalid") return policy.result;
    const shared = activeTeamIds.includes(policy.teamId) ? [policy.sharedId] : [];
    const assignTask = userId === policy.leadId ? [...shared, policy.hiddenId] : [];
    return {
      revision: policy.revision,
      agentIds: { discover: [...shared, ...shared, policy.foreignId], chat: shared, assignTask },
    };
  },
}), import.meta.url);
