import { z } from "zod";
import { AI_PROVIDER_PLUGIN_HARNESSES, aiProviderPluginSlug } from "./ai-provider-plugin.js";
import {
  awsAgentCoreConnectionConfigSchema,
  resolveAwsAgentCoreRegionEndpoints,
} from "./aws-agentcore.js";
import {
  microsoftFoundryConnectionConfigSchema,
  parseMicrosoftFoundryProjectEndpoint,
} from "./microsoft-foundry.js";

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  return octets as [number, number, number, number];
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "localhost" || normalized === "[::1]") return true;
  const ipv4 = parseIpv4Octets(normalized);
  return ipv4 !== null && ipv4[0] === 127;
}

function isPrivateNetworkHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (isLoopbackHost(normalized)) return true;
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (normalized === "[fd00:ec2::254]") return false;
  return /^\[f[cd][0-9a-f]{2}:[0-9a-f:]+\]$/.test(normalized);
}

export const BOUNDLESS_REGIONS = ["us", "eu"] as const;
export type BoundlessRegion = (typeof BOUNDLESS_REGIONS)[number];

/** Fixed official Boundless inference origins; never accepts caller-supplied URLs. */
export function boundlessApiOrigin(region?: string | null): string {
  return region === "eu"
    ? "https://api.eu.inference.boundless.network"
    : "https://api.inference.boundless.network";
}

export const YOUCOM_API_ORIGIN = "https://api.you.com";

const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

export const AI_PROVIDER_MODEL_MODALITIES = ["text", "audio", "image", "video", "pdf"] as const;
export const aiProviderModelModalitiesSchema = z
  .object({
    input: z.array(z.enum(AI_PROVIDER_MODEL_MODALITIES)).max(5).optional(),
    output: z.array(z.enum(AI_PROVIDER_MODEL_MODALITIES)).max(5).optional(),
  })
  .strict();
export type AiProviderModelModalities = z.infer<typeof aiProviderModelModalitiesSchema>;

/** Value-free routing stored on the connection, never supplied by an agent binding. */
export const aiProviderRoutingSchema = z
  .object({
    kind: z.enum([
      "openrouter",
      "bedrock",
      "boundless",
      "youcom-inference",
      "microsoft-foundry",
      "aws-agentcore",
      "gateway",
      "local",
      "plugin",
    ]),
    protocol: z.enum(["responses", "messages", "chat", "bedrock"]),
    baseUrl: z.string().trim().max(2048).optional(),
    auth: z
      .enum(["bearer", "api_key", "none"])
      .default("bearer"),
    region: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .optional(),
    foundry: microsoftFoundryConnectionConfigSchema.optional(),
    awsAgentcore: awsAgentCoreConnectionConfigSchema.optional(),
    pluginKey: z.string().trim().min(1).max(160).optional(),
    harnesses: z.array(z.enum(AI_PROVIDER_PLUGIN_HARNESSES)).min(1).max(8).optional(),
    models: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(256),
            label: z.string().trim().max(160).optional(),
            attachment: z.boolean().optional(),
            modalities: aiProviderModelModalitiesSchema.optional(),
          })
          .strict(),
      )
      .max(200)
      .default([]),
  })
  .strict()
  .superRefine((route, ctx) => {
    const invalid = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (route.kind === "bedrock") {
      if (
        route.protocol !== "bedrock" ||
        !route.region ||
        !AWS_REGION_PATTERN.test(route.region) ||
        route.auth !== "bearer" ||
        route.baseUrl
      )
        invalid(
          "Bedrock requires a region and a Bedrock API key.",
        );
    } else if (
      route.protocol === "bedrock" ||
      (route.region && route.kind !== "boundless")
    )
      invalid("AWS settings require Bedrock.");
    if (route.kind === "youcom-inference" &&
        (route.baseUrl !== undefined || route.auth !== "bearer" || route.protocol !== "chat")) {
      invalid("You.com uses its official inference endpoint and a bearer API key.");
    }
    if (route.kind === "boundless") {
      if (
        route.baseUrl ||
        route.auth !== "bearer" ||
        (route.region !== undefined && !(BOUNDLESS_REGIONS as readonly string[]).includes(route.region))
      )
        invalid("Boundless uses its official US or EU endpoint and an API key.");
    }
    if (route.kind === "microsoft-foundry") {
      if (
        !route.foundry ||
        route.baseUrl ||
        route.region ||
        route.auth !== "bearer" ||
        route.protocol === "bedrock"
      ) {
        invalid("Microsoft Foundry requires a valid Foundry project configuration and bearer runtime auth.");
      } else if (!parseMicrosoftFoundryProjectEndpoint(route.foundry.projectEndpoint)) {
        invalid(
          "Microsoft Foundry project endpoint must be https://<account>.services.ai.azure.com/api/projects/<project>.",
        );
      }
    } else if (route.foundry) {
      invalid("Microsoft Foundry settings require kind 'microsoft-foundry'.");
    }
    if (route.kind === "aws-agentcore") {
      if (
        !route.awsAgentcore ||
        route.baseUrl ||
        route.region ||
        route.auth !== "bearer" ||
        route.protocol === "bedrock"
      ) {
        invalid(
          "AWS Bedrock & AgentCore requires a valid AWS configuration and bearer runtime auth.",
        );
      } else if (!resolveAwsAgentCoreRegionEndpoints(route.awsAgentcore.region)) {
        invalid("AWS Bedrock & AgentCore requires a valid AWS region.");
      }
    } else if (route.awsAgentcore) {
      invalid("AWS Bedrock & AgentCore settings require kind 'aws-agentcore'.");
    }
    if (route.kind === "plugin") {
      if (!route.pluginKey || route.baseUrl || route.region || route.auth !== "bearer" || route.protocol === "bedrock") {
        invalid("Plugin AI providers require a plugin key, non-Bedrock protocol, and bearer runtime auth.");
      }
    } else if (route.pluginKey || route.harnesses) {
      invalid("Plugin routing fields require kind 'plugin'.");
    }
    if (
      route.kind === "openrouter" &&
      (route.baseUrl || route.auth !== "bearer")
    )
      invalid("OpenRouter uses its official endpoint and an API key.");
    if (route.auth === "api_key" && route.protocol !== "messages")
      invalid("API-key header authentication requires Anthropic Messages.");
    if (route.kind === "gateway" || route.kind === "local") {
      try {
        const url = new URL(route.baseUrl ?? "");
        if (
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          (url.protocol !== "https:" && url.protocol !== "http:")
        )
          throw new Error();
        if (route.kind === "local") {
          if (!isPrivateNetworkHost(url.hostname))
            invalid(
              "A local endpoint must use localhost, a loopback address, or a private network address.",
            );
        } else if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) {
          throw new Error();
        }
      } catch {
        invalid(
          "Enter an HTTPS base URL without credentials, query parameters, or a fragment. Local endpoints may use HTTP.",
        );
      }
    }
  });
export type AiProviderRouting = z.infer<typeof aiProviderRoutingSchema>;
export function aiRoutingHarness(
  adapter: string,
  provider?: unknown,
  acpxAgent?: unknown,
): string {
  if (adapter !== "paperclip_runner") return adapter;
  if (provider === "acpx" && acpxAgent === "copilot") return "copilot_runtime";
  if (provider === "acpx" && acpxAgent === "antigravity") return "antigravity_runtime";
  const runner =
    provider === "acpx" && ["claude", "grok", "pi"].includes(String(acpxAgent))
      ? acpxAgent
      : provider;
  return (
    (
      {
        claude: "claude_local",
        codex: "codex_local",
        opencode: "opencode_local",
        grok: "grok_local",
        pi: "pi_local",
      } as Record<string, string>
    )[String(runner)] ?? "unsupported"
  );
}
/** Plugin Runner transfers a routed URL and key only for OpenCode. */
export function supportsYouComInference(harness: string, pluginRunner: boolean): boolean {
  return pluginRunner
    ? harness === "opencode_local"
    : ["claude_local", "codex_local", "opencode_local", "hermes_local"].includes(harness);
}

export function isAiRoutingCompatible(
  route: AiProviderRouting,
  harness: string,
): boolean {
  if (route.kind === "bedrock") return harness === "claude_local";
  if (route.kind === "openrouter")
    return [
      "claude_local",
      "codex_local",
      "opencode_local",
      "pi_local",
      "hermes_local",
    ].includes(harness);
  if (route.kind === "youcom-inference") return supportsYouComInference(harness, false);
  if (route.kind === "boundless")
    return [
      "claude_local",
      "codex_local",
      "opencode_local",
      "hermes_local",
    ].includes(harness);
  if (route.kind === "microsoft-foundry" || route.kind === "aws-agentcore")
    return [
      "claude_local",
      "codex_local",
      "opencode_local",
      "pi_local",
      "hermes_local",
    ].includes(harness);
  const protocolCompatible =
    route.protocol === "responses"
      ? harness === "codex_local"
      : route.protocol === "messages"
        ? harness === "claude_local"
        : ["opencode_local", "hermes_local"].includes(harness);
  if (!protocolCompatible) return false;
  if (route.kind === "plugin" && route.harnesses?.length) {
    return (route.harnesses as readonly string[]).includes(harness);
  }
  return true;
}
export function aiRoutingBaseUrl(
  route: AiProviderRouting,
  harness: string,
  options: { allowLoopbackHttpForTest?: boolean } = {},
): string {
  if (route.kind === "openrouter") {
    return `https://openrouter.ai/api${harness === "claude_local" ? "" : "/v1"}`;
  }
  if (route.kind === "boundless") {
    return `${boundlessApiOrigin(route.region)}${harness === "claude_local" ? "" : "/v1"}`;
  }
  if (route.kind === "youcom-inference") {
    return harness === "claude_local" ? YOUCOM_API_ORIGIN : `${YOUCOM_API_ORIGIN}/v1`;
  }
  if (route.kind === "microsoft-foundry") {
    if (route.baseUrl) return route.baseUrl.replace(/\/+$/, "");
    const parsed = route.foundry
      ? parseMicrosoftFoundryProjectEndpoint(route.foundry.projectEndpoint, {
          allowLoopbackHttpForTest: Boolean(options.allowLoopbackHttpForTest),
        })
      : null;
    if (!parsed) return "";
    return harness === "claude_local"
      ? `${parsed.accountOrigin}/anthropic`
      : parsed.openAiBaseUrl;
  }
  if (route.kind === "aws-agentcore") {
    if (route.baseUrl) return route.baseUrl.replace(/\/+$/, "");
    const endpoints = route.awsAgentcore
      ? resolveAwsAgentCoreRegionEndpoints(route.awsAgentcore.region)
      : null;
    if (!endpoints) return "";
    return harness === "claude_local"
      ? `${endpoints.bedrockRuntimeOrigin}/anthropic`
      : endpoints.openAiBaseUrl;
  }
  return (route.baseUrl ?? "").replace(/\/+$/, "");
}

export function aiRoutingModel(
  route: AiProviderRouting,
  harness: string,
  model: string,
): string {
  if (
    !model ||
    (harness !== "opencode_local" &&
      !(
        harness === "pi_local" &&
        (route.kind === "openrouter" ||
          route.kind === "microsoft-foundry" ||
          route.kind === "aws-agentcore")
      ))
  ) {
    return model;
  }
  const prefix = route.kind === "openrouter" ? "openrouter" : "paperclip";
  return model.startsWith(`${prefix}/`) ? model : `${prefix}/${model}`;
}

/** Catalog identity is derived from routing, including accounts saved before these rows existed. */
export function aiConnectionCatalogSlug(provider: string, routing?: Pick<AiProviderRouting, "kind" | "protocol" | "pluginKey">): string {
  if (routing?.kind === "plugin" && routing.pluginKey) {
    return aiProviderPluginSlug(routing.pluginKey);
  }
  if (routing?.kind === "gateway") {
    return routing.protocol === "messages" ? "messages-api"
      : routing.protocol === "chat" ? "chat-completions-api" : "responses-api";
  }
  if (!routing && provider === "github") return "github-copilot";
  if (!routing && provider === "google") return "antigravity";
  return routing?.kind ?? provider;
}

/** Direct catalog setup presets; legacy gateway links still open their existing setup. */
export function aiProviderSetupPreset(source: string | null): {
  provider: "openrouter" | "bedrock" | "boundless" | "youcom-inference" | "microsoft-foundry" | "aws-agentcore" | "gateway" | "local" | "google";
  protocol?: AiProviderRouting["protocol"];
  label?: string;
} | undefined {
  switch (source) {
    case "responses-api": return { provider: "gateway", protocol: "responses", label: "Responses API" };
    case "messages-api": return { provider: "gateway", protocol: "messages", label: "Messages API" };
    case "chat-completions-api": return { provider: "gateway", protocol: "chat", label: "Chat Completions API" };
    case "antigravity":
    case "google":
    case "google-ai":
      return { provider: "google", label: "Antigravity" };
    case "openrouter": case "bedrock": case "boundless": case "youcom-inference": case "microsoft-foundry": case "aws-agentcore": case "gateway": case "local": return { provider: source };
    default: return undefined;
  }
}
