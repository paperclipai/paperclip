export type AdapterLoginCommandKey = "claude" | "codex" | "grok";

const LOGIN_COMMAND_KEY_BY_ADAPTER_TYPE: Readonly<Record<string, AdapterLoginCommandKey>> = {
  claude_local: "claude",
  codex_local: "codex",
  grok_local: "grok",
};

export const ADAPTER_LOGIN_CREDENTIAL_SOURCE: Readonly<Record<AdapterLoginCommandKey, "terminal" | "file">> = {
  claude: "terminal",
  codex: "file",
  grok: "file",
};

export function adapterLoginCommandKey(adapterType: string): AdapterLoginCommandKey | undefined {
  return Object.hasOwn(LOGIN_COMMAND_KEY_BY_ADAPTER_TYPE, adapterType)
    ? LOGIN_COMMAND_KEY_BY_ADAPTER_TYPE[adapterType]
    : undefined;
}

export function isAdapterLoginCommandKey(value: unknown): value is AdapterLoginCommandKey {
  return typeof value === "string" && Object.hasOwn(ADAPTER_LOGIN_CREDENTIAL_SOURCE, value);
}

export function adapterLoginTypes(): string[] {
  return Object.keys(LOGIN_COMMAND_KEY_BY_ADAPTER_TYPE).sort();
}
