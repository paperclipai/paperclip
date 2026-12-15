export type GatewayFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Supplied by a host that controls which addresses the gateway requests may reach. */
export interface HermesGatewayNetwork {
  /** Like `fetch`, but rejects with code `remote_http_private_endpoint` when the address is not allowed. */
  fetch: GatewayFetch;
}

/** Without a network, requests use the platform's `fetch`. */
export function gatewayFetch(network: HermesGatewayNetwork | undefined): GatewayFetch {
  return network?.fetch ?? ((url, init) => fetch(url, init));
}

export function isAddressRefusal(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === "remote_http_private_endpoint";
}
