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

export const aiProviderPluginDescriptorSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(500),
  protocol: z.enum(AI_PROVIDER_PLUGIN_PROTOCOLS),
  logoUrl: aiProviderPluginLogoUrlSchema.optional(),
  darkLogoUrl: aiProviderPluginLogoUrlSchema.optional(),
  harnesses: z.array(z.enum(AI_PROVIDER_PLUGIN_HARNESSES)).min(1).max(8).optional(),
}).strict().refine((value) => !value.darkLogoUrl || Boolean(value.logoUrl), {
  message: "logoUrl is required when darkLogoUrl is set.",
  path: ["darkLogoUrl"],
});
export type AiProviderPluginDescriptor = z.infer<typeof aiProviderPluginDescriptorSchema>;

export const aiProviderCatalogModelSchema = z.object({
  id: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(160),
}).strict();
export type AiProviderCatalogModel = z.infer<typeof aiProviderCatalogModelSchema>;

export const aiProviderCatalogResultSchema = z.object({
  available: z.boolean(),
  reason: z.string().trim().max(300).optional(),
  defaultModel: z.string().trim().min(1).max(256).optional(),
  models: z.array(aiProviderCatalogModelSchema).max(200).default([]),
}).strict();
export type AiProviderCatalogResult = z.infer<typeof aiProviderCatalogResultSchema>;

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

export interface AiProviderPluginSummary {
  pluginKey: string;
  slug: string;
  name: string;
  description: string;
  protocol: AiProviderPluginProtocol;
  logoUrl?: string;
  darkLogoUrl?: string;
  harnesses?: AiProviderPluginHarness[];
  available: boolean;
  reason?: string;
  defaultModel?: string;
  models: AiProviderCatalogModel[];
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
