/** Settings → Agents nav entries. Kept light so the sidebar doesn't load the page. */
export const AI_PROVIDER_PAGES = [
  { slug: "claude", title: "Claude" },
  { slug: "openai", title: "OpenAI" },
  { slug: "openrouter", title: "OpenRouter" },
  { slug: "other", title: "Other providers" },
] as const;

export const aiProviderPageHref = (slug: string) => `/company/settings/agents/${slug}`;
