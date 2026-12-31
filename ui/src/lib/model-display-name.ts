export interface ModelDisplayName {
  name: string;
  via?: string;
}

const ROUTES: Record<string, string> = {
  "amazon-bedrock": "Amazon Bedrock",
  "aws-agentcore": "AWS Bedrock & AgentCore",
  bedrock: "Amazon Bedrock",
  openrouter: "OpenRouter",
  "github-copilot": "GitHub Copilot",
  "google-vertex": "Google Vertex",
  "google-vertex-anthropic": "Google Vertex",
  azure: "Azure",
  "microsoft-foundry": "Microsoft Foundry",
  boundless: "Boundless",
};

const MAKERS: Record<string, string> = {
  openai: "OpenAI",
  amazon: "Amazon",
  meta: "Meta",
  mistral: "Mistral",
  mistralai: "Mistral",
  deepseek: "DeepSeek",
  cohere: "Cohere",
  qwen: "Qwen",
  moonshotai: "Moonshot",
  "z-ai": "Z.ai",
  paperclip: "Paperclip",
  opencode: "OpenCode",
};

const SELF_NAMED = new Set(["anthropic", "google", "xai", "x-ai"]);

const WORDS: Record<string, string> = { gpt: "GPT", oss: "OSS", ai: "AI", glm: "GLM", llama: "Llama" };

const REGION = /^(?:us|eu|apac|global|us-gov)\./;
const RELEASE_SUFFIX = /(?::\d+|-v\d+|[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/;

function titleCase(token: string): string {
  if (WORDS[token]) return WORDS[token];
  if (/^\d/.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

export function modelDisplayName(id: string): ModelDisplayName {
  const segments = id.trim().split("/").filter(Boolean);
  if (!segments.length) return { name: id };
  const route = segments.length > 1 ? segments[0] : undefined;
  let model = segments[segments.length - 1].replace(REGION, "");
  let maker = segments.length > 2 ? segments[1] : route && !ROUTES[route] ? route : undefined;
  const dotted = /^([a-z][a-z0-9-]*)\.(?=[a-z])/.exec(model);
  if (dotted) {
    maker = dotted[1];
    model = model.slice(dotted[0].length);
  }
  while (RELEASE_SUFFIX.test(model)) model = model.replace(RELEASE_SUFFIX, "");
  const words: string[] = [];
  for (const token of model.split(/[-_]/).filter(Boolean)) {
    const previous = words[words.length - 1];
    if (/^\d+$/.test(token) && previous && /^\d+$/.test(previous)) words[words.length - 1] = `${previous}.${token}`;
    else words.push(titleCase(token));
  }
  const brand = maker && !SELF_NAMED.has(maker) ? MAKERS[maker] ?? titleCase(maker) : undefined;
  const base = words.join(" ");
  const name = brand && !base.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${base}` : base;
  const via = route && ROUTES[route] ? ROUTES[route] : undefined;
  return { name: name || id, via };
}

export function modelDisplayLabel(id: string): string {
  const { name, via } = modelDisplayName(id);
  return via ? `${name} · ${via}` : name;
}
