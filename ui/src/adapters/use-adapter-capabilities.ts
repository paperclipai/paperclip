import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { type AdapterCapabilities } from "@/api/adapters";
import { adapterCatalogQueryOptions } from "@/adapters/adapters-query";

const ALL_FALSE: AdapterCapabilities = {
  supportsInstructionsBundle: false,
  supportsSkills: false,
  supportsLocalAgentJwt: false,
  requiresMaterializedRuntimeSkills: false,
  supportsAcp: false,
  needsNoManagedSandbox: false,
};

const OUTBOUND_NO_SANDBOX_DEFAULT: AdapterCapabilities = {
  ...ALL_FALSE,
  needsNoManagedSandbox: true,
};

/**
 * Synchronous fallback for known built-in adapter types so capability checks
 * return correct values on first render before the /api/adapters call resolves.
 *
 * The `login` value for `claude_local`, `codex_local`, and `grok_local` and
 * `needsNoManagedSandbox` for shipped outbound adapters mirror the server's
 * declarations in `server/src/adapters/registry.ts`. Once `/api/adapters`
 * resolves, live server capabilities override these defaults (including
 * external overrides of built-in adapter types).
 */
const KNOWN_DEFAULTS: Record<string, AdapterCapabilities> = {
  claude_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: false, supportsAcp: true, needsNoManagedSandbox: false, login: { panelMode: "submitted_browser_code", timeoutPolicy: "fixed" } },
  codex_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: false, supportsAcp: true, needsNoManagedSandbox: false, login: { panelMode: "displayed_code", timeoutPolicy: "caller_bounded" } },
  paperclip_runner: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: false, requiresMaterializedRuntimeSkills: false, supportsAcp: false, needsNoManagedSandbox: false },
  cursor: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: true, supportsAcp: false, needsNoManagedSandbox: false },
  gemini_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: true, supportsAcp: true, needsNoManagedSandbox: false },
  grok_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: true, supportsAcp: false, needsNoManagedSandbox: false, login: { panelMode: "displayed_code", timeoutPolicy: "caller_bounded" } },
  kimi_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: true, supportsAcp: true, needsNoManagedSandbox: false },
  opencode_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: true, supportsAcp: false, needsNoManagedSandbox: false },
  pi_local: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true, requiresMaterializedRuntimeSkills: true, supportsAcp: false, needsNoManagedSandbox: false },
  hermes_gateway: OUTBOUND_NO_SANDBOX_DEFAULT,
  openclaw_gateway: OUTBOUND_NO_SANDBOX_DEFAULT,
  http: OUTBOUND_NO_SANDBOX_DEFAULT,
  headless: OUTBOUND_NO_SANDBOX_DEFAULT,
};

/**
 * Returns a lookup function that resolves adapter capabilities by type.
 *
 * Capabilities are fetched from the server adapter listing API and cached
 * via react-query. Before the data loads, known built-in adapter types
 * return correct synchronous defaults to avoid cold-load regressions.
 */
export function useAdapterCapabilities(): (type: string) => AdapterCapabilities {
  const { data: adapters } = useQuery(adapterCatalogQueryOptions());

  const capMap = useMemo(() => {
    const map = new Map<string, AdapterCapabilities>();
    if (adapters) {
      for (const a of adapters) {
        map.set(a.type, a.capabilities);
      }
    }
    return map;
  }, [adapters]);

  return (type: string): AdapterCapabilities =>
    capMap.get(type) ?? KNOWN_DEFAULTS[type] ?? ALL_FALSE;
}
