export const AI_ACCOUNTS_SETTINGS_PATH = "/company/settings/ai-accounts";

/**
 * Settings → AI accounts. `provider` opens that provider's connect flow;
 * `reconnect` opens the reconnect flow for one saved account.
 */
export function aiAccountsSettingsHref(options: { provider?: string; reconnect?: string } = {}): string {
  const params = new URLSearchParams();
  if (options.provider) params.set("connect", options.provider);
  if (options.reconnect) params.set("reconnect", options.reconnect);
  const query = params.toString();
  return query ? `${AI_ACCOUNTS_SETTINGS_PATH}?${query}` : AI_ACCOUNTS_SETTINGS_PATH;
}
