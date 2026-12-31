import { freshMuseMarker, isFreshMuseSecret, type MuseFreshSetup } from "./muse-fresh-setup.js";
import type { Db, museAgentBindings } from "@paperclipai/db";
import { MUSE_RESOURCE_PATH } from "@paperclipai/shared";
import { createPublicMcpOAuth, livePublicMcpConfig } from "./public-mcp/oauth.js";
import { musePublicOrigin } from "./muse-setup.js";
import type { LiveOrigin } from "./live-origin.js";
type Binding = typeof museAgentBindings.$inferSelect;
export type MuseAuthorizationCodes = ReturnType<typeof museAuthorizationCodes>;

function museAuthorizationCodes(setup?: MuseFreshSetup) {
  return {
    lookup(value: string, digest: string) {
      return isFreshMuseSecret(value) ? freshMuseMarker(value, digest) : digest;
    },
    async authorize(db: Db, origin: string, binding: Binding, ticket: string, nonce: string) {
      if (!isFreshMuseSecret(ticket)) return nonce;
      if (!await setup?.permits(db, origin, binding, ticket, "authorize")) return null;
      return freshMuseMarker(ticket, nonce);
    },
    async canExchange(db: Db, origin: string, binding: Binding, lookup: string) {
      return !isFreshMuseSecret(lookup) || !!await setup?.permits(db, origin, binding, lookup, "exchange");
    },
  };
}

/** Dedicated Muse mode reuses only OAuth lifecycle; it exposes no MCP executor. */
export function museOAuth(db:Db,publicOrigin?: LiveOrigin<string | undefined>, freshSetup?: MuseFreshSetup) {
  return createPublicMcpOAuth(db,livePublicMcpConfig(()=>musePublicOrigin(publicOrigin),MUSE_RESOURCE_PATH),{mode:"muse_agent", museCodes: museAuthorizationCodes(freshSetup)});
}
