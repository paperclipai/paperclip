export type GatewayFetch = (
  url: string,
  init: RequestInit,
  options?: { reuseConnection?: boolean },
) => Promise<Response>;

export interface HermesGatewayNetwork {
  fetch: GatewayFetch;
  isAddressRefusal(error: unknown): boolean;
}

export class GatewayAddressRefusedError extends Error {}

export function gatewayFetch(network: HermesGatewayNetwork | undefined): GatewayFetch {
  if (!network) return (url, init) => fetch(url, init);
  return async (url, init, options) => {
    try {
      return await network.fetch(url, init, options);
    } catch (error) {
      if (!network.isAddressRefusal(error)) throw error;
      throw new GatewayAddressRefusedError(error instanceof Error ? error.message : String(error), { cause: error });
    }
  };
}
