import { z } from "zod";

export const AI_PROVIDER_PLUGIN_PROTOCOLS = ["chat", "responses", "messages"] as const;
export type AiProviderPluginProtocol = (typeof AI_PROVIDER_PLUGIN_PROTOCOLS)[number];

export const AI_PROVIDER_PLUGIN_HARNESSES = [
  "opencode_local",
  "codex_local",
  "claude_local",
  "hermes_local",
] as const;
export type AiProviderPluginHarness = (typeof AI_PROVIDER_PLUGIN_HARNESSES)[number];

const aiProviderPluginLogoUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^\/[a-zA-Z0-9._/-]+$/)
  .refine((value) => !value.includes("..") && !value.startsWith("//"), {
    message: "Logo URL must be a root-relative path without traversal.",
  });

export const aiProviderPluginManagedHarnessSchema = z.object({
  baseHarness: z.enum(AI_PROVIDER_PLUGIN_HARNESSES),
  label: z.string().trim().min(1).max(100).optional(),
  hideFromPlugins: z.boolean().default(true),
  hideModelSelector: z.boolean().default(true),
  autoEnable: z.boolean().default(true),
}).strict();
export type AiProviderPluginManagedHarness = z.infer<typeof aiProviderPluginManagedHarnessSchema>;

function isManagedHarnessProtocolCompatible(
  protocol: AiProviderPluginProtocol,
  baseHarness: AiProviderPluginHarness,
): boolean {
  if (protocol === "responses") return baseHarness === "codex_local";
  if (protocol === "messages") return baseHarness === "claude_local";
  return baseHarness === "opencode_local" || baseHarness === "hermes_local";
}

export const aiProviderPluginDescriptorSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(500),
  protocol: z.enum(AI_PROVIDER_PLUGIN_PROTOCOLS),
  logoUrl: aiProviderPluginLogoUrlSchema.optional(),
  darkLogoUrl: aiProviderPluginLogoUrlSchema.optional(),
  harnesses: z.array(z.enum(AI_PROVIDER_PLUGIN_HARNESSES)).min(1).max(8).optional(),
  managedHarness: aiProviderPluginManagedHarnessSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.darkLogoUrl && !value.logoUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "logoUrl is required when darkLogoUrl is set.",
      path: ["darkLogoUrl"],
    });
  }
  if (value.managedHarness) {
    if (!isManagedHarnessProtocolCompatible(value.protocol, value.managedHarness.baseHarness)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "managedHarness.baseHarness is incompatible with protocol.",
        path: ["managedHarness", "baseHarness"],
      });
    }
    if (value.harnesses?.length && !value.harnesses.includes(value.managedHarness.baseHarness)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "managedHarness.baseHarness must be included in harnesses.",
        path: ["managedHarness", "baseHarness"],
      });
    }
  }
});
export type AiProviderPluginDescriptor = z.infer<typeof aiProviderPluginDescriptorSchema>;

export const aiProviderCatalogModelSchema = z.object({
  id: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(160),
}).strict();
export type AiProviderCatalogModel = z.infer<typeof aiProviderCatalogModelSchema>;

const aiProviderEmailDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/, {
    message: "Allowed email domain must be a valid domain name without a leading @.",
  });

export const aiProviderCatalogResultSchema = z.object({
  available: z.boolean(),
  reason: z.string().trim().max(300).optional(),
  defaultModel: z.string().trim().min(1).max(256).optional(),
  models: z.array(aiProviderCatalogModelSchema).max(200).default([]),
  /**
   * Optional server-enforced allowlist of verified user email domains (e.g.
   * `["example.com"]`) permitted to discover or bind this AI provider. Omitted
   * or empty means any authorized company user may use it. Never exposed to
   * browser clients in `AiProviderPluginSummary`.
   */
  allowedUserEmailDomains: z.array(aiProviderEmailDomainSchema).max(50).optional(),
}).strict();
export type AiProviderCatalogResult = z.infer<typeof aiProviderCatalogResultSchema>;

export const AI_PROVIDER_RESTRICTED_REASON = "This AI provider is restricted to authorized accounts.";

export function isEmailAllowedForDomains(
  email: string | null | undefined,
  allowedDomains?: readonly string[],
): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.indexOf("@");
  if (atIndex <= 0 || normalized.lastIndexOf("@") !== atIndex) return false;
  const domain = normalized.slice(atIndex + 1);
  if (!domain) return false;
  return allowedDomains.some((allowed) => domain === allowed.trim().toLowerCase());
}

export const aiProviderRuntimeRequestSchema = z.object({
  companyId: z.string().min(1),
  connectionId: z.string().min(1),
  grantId: z.string().min(1),
  agentId: z.string().min(1),
  model: z.string().trim().min(1).max(256).optional(),
  protocol: z.enum(AI_PROVIDER_PLUGIN_PROTOCOLS),
  isProbe: z.boolean(),
}).strict();
export type AiProviderRuntimeRequest = z.infer<typeof aiProviderRuntimeRequestSchema>;

export const aiProviderRuntimeResultSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: z.string().trim().min(1).max(32768),
  model: z.string().trim().min(1).max(256).optional(),
  leaseId: z.string().trim().min(1).max(256),
  expiresAt: z.string().trim().min(1).max(128).optional(),
}).strict();
export type AiProviderRuntimeResult = z.infer<typeof aiProviderRuntimeResultSchema>;

export const aiProviderRevokeRequestSchema = z.object({
  companyId: z.string().min(1),
  connectionId: z.string().min(1),
  grantId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  leaseId: z.string().min(1).optional(),
}).strict();
export type AiProviderRevokeRequest = z.infer<typeof aiProviderRevokeRequestSchema>;

export interface AiProviderPluginManagedConnection {
  connectionId: string;
  grantId: string;
  provider: "openai" | "anthropic";
  method: "api_key";
}

export interface AiProviderPluginSummary {
  pluginKey: string;
  slug: string;
  name: string;
  description: string;
  protocol: AiProviderPluginProtocol;
  logoUrl?: string;
  darkLogoUrl?: string;
  harnesses?: AiProviderPluginHarness[];
  managedHarness?: AiProviderPluginManagedHarness;
  managedConnection?: AiProviderPluginManagedConnection;
  available: boolean;
  reason?: string;
  defaultModel?: string;
  models: AiProviderCatalogModel[];
}

export const MANAGED_AI_HARNESS_CHOICE_PREFIX = "ai_plugin:";

export function managedAiHarnessChoiceId(pluginKey: string): string {
  return `${MANAGED_AI_HARNESS_CHOICE_PREFIX}${pluginKey}`;
}

export function parseManagedAiHarnessChoiceId(choice: string): string | null {
  if (!choice.startsWith(MANAGED_AI_HARNESS_CHOICE_PREFIX)) return null;
  const pluginKey = choice.slice(MANAGED_AI_HARNESS_CHOICE_PREFIX.length).trim();
  return pluginKey.length > 0 ? pluginKey : null;
}

export function managedAiHarnessLabel(
  provider: Pick<AiProviderPluginSummary, "name" | "managedHarness">,
): string {
  return provider.managedHarness?.label ?? provider.name;
}

/** Stable, collision-free catalog identity across plugin reinstallations. */
export function aiProviderPluginSlug(pluginKey: string): string {
  return `ai-provider-${Array.from(pluginKey, (character) => character.charCodeAt(0).toString(16).padStart(2, "0")).join("")}`;
}

export function aiProviderPluginAppDefinition(
  pluginKey: string,
  descriptor: AiProviderPluginDescriptor,
  availability: { available: boolean; reason?: string } = { available: true },
): import("./types/app-definition.js").AppDefinition {
  return {
    schemaVersion: 1,
    slug: aiProviderPluginSlug(pluginKey),
    name: descriptor.name,
    description: descriptor.description,
    categories: ["ai"],
    branding: {
      logoUrl: descriptor.logoUrl ?? "/brands/apps/api-key-generic.svg",
      ...(descriptor.darkLogoUrl ? { darkLogoUrl: descriptor.darkLogoUrl } : {}),
    },
    urlPatterns: [],
    aiProvider: { pluginKey, protocol: descriptor.protocol },
    availability,
    methods: [],
  };
}
