import {
  guardedRemoteHttpFetch,
  type RemoteHttpSocketFactory,
} from "../services/remote-http-fetch.js";
import { parseRemoteHttpEndpoint } from "../services/remote-http-endpoint-guard.js";
import { httpAdapterPrivateEndpointAllowlist } from "./http/remote-fetch.js";

const PRIVATE_ENDPOINT_ALLOWLIST_ENV = "PAPERCLIP_MODEL_DISCOVERY_PRIVATE_ENDPOINT_ALLOWLIST";

export class ModelDiscoveryEndpointError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "ModelDiscoveryEndpointError";
    this.code = code;
  }
}

function endpointError(message: string, code: string) {
  return new ModelDiscoveryEndpointError(
    message
      .replaceAll("Remote MCP connection", "Model discovery endpoint")
      .replaceAll("Remote MCP endpoint", "Model discovery endpoint"),
    code,
  );
}

export function modelDiscoveryPrivateEndpointAllowlist(
  raw = process.env[PRIVATE_ENDPOINT_ALLOWLIST_ENV] ?? "",
): ReadonlySet<string> {
  return httpAdapterPrivateEndpointAllowlist(raw);
}

type ModelDiscoveryFetchOptions = {
  privateEndpointAllowlist?: ReadonlySet<string>;
  socketFactory?: RemoteHttpSocketFactory;
  unpinnedFetch?: typeof fetch;
};

export function createModelDiscoveryFetch(
  options: ModelDiscoveryFetchOptions = {},
): typeof fetch {
  const allowlist = options.privateEndpointAllowlist ?? modelDiscoveryPrivateEndpointAllowlist();
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const endpoint = parseRemoteHttpEndpoint(url, endpointError);
    return guardedRemoteHttpFetch(endpoint, init ?? {}, {
      allowPrivateNetwork: allowlist.has(endpoint.origin.toLowerCase()),
      error: endpointError,
      socketFactory: options.socketFactory,
      unpinnedFetch: options.unpinnedFetch,
    });
  }) as typeof fetch;
}
