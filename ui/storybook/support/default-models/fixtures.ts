import { CURRENT_AGENT_MODELS, type CompanyDefaultModelsView } from "@paperclipai/shared";

const OPENAI = { connectionId: "11111111-1111-4111-8111-111111111102", grantId: "11111111-1111-4111-8111-111111111202" };
const CLAUDE = { connectionId: "11111111-1111-4111-8111-111111111101", grantId: "11111111-1111-4111-8111-111111111201" };

/** Simulated company: everyday agents on GPT-6.2 Sol, the Summarizer on Claude Haiku 5.5. */
export const defaultModelsView: CompanyDefaultModelsView = {
  canManage: true,
  models: [...CURRENT_AGENT_MODELS],
  defaults: [
    { category: "everyday", ...OPENAI, aiProvider: "openai", model: "gpt-6.2-sol", configured: true },
    { category: "light", ...CLAUDE, aiProvider: "anthropic", model: "claude-haiku-5-5", configured: true },
  ],
  connections: [
    { ...OPENAI, name: "Company ChatGPT", aiProvider: "openai", method: "subscription", status: "connected", models: ["gpt-6.2-sol"] },
    { ...CLAUDE, name: "Company Claude", aiProvider: "anthropic", method: "subscription", status: "connected",
      models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"] },
  ],
  agents: [
    { id: "a1", name: "Chief of Staff", model: "gpt-6.2-sol", builtIn: false, outdated: false, category: "everyday" },
    { id: "a2", name: "Operations Lead", model: "gpt-6.2-sol", builtIn: false, outdated: false, category: "everyday" },
    { id: "a3", name: "Outcome Auditor", model: "gpt-6.2-sol", builtIn: false, outdated: false, category: "everyday" },
    { id: "a4", name: "Summarizer", model: "claude-haiku-5-5", builtIn: true, outdated: false, category: "light" },
    { id: "a5", name: "Reflection Coach", model: "claude-haiku-4-5", builtIn: true, outdated: true, category: null },
  ],
};

export const unconfiguredDefaultModelsView: CompanyDefaultModelsView = {
  ...defaultModelsView,
  defaults: [
    { category: "everyday", connectionId: null, grantId: null, aiProvider: null, model: "gpt-6.2-sol", configured: false },
    { category: "light", connectionId: null, grantId: null, aiProvider: null, model: "claude-haiku-5-5", configured: false },
  ],
  agents: defaultModelsView.agents.map((agent) => ({ ...agent, category: null })),
};
