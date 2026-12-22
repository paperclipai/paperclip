/** Optional fields for the Pi CLI adapter. */
export const piLocalFallbackConfigFields = {
  fallbackModel: { type: "string", label: "Fallback model", placeholder: "provider/model" },
  fallbackThinking: {
    type: "enum",
    label: "Fallback thinking",
    values: ["off", "minimal", "low", "medium", "high", "xhigh"],
  },
} as const;
