import type { MuseFreshSetup } from "./muse-fresh-setup.js";
import type { Db } from "@paperclipai/db";
import { MUSE_RESOURCE_PATH } from "@paperclipai/shared";
import { createPublicMcpOAuth, livePublicMcpConfig } from "./public-mcp/oauth.js";
import { musePublicOrigin } from "./muse-setup.js";
import type { LiveOrigin } from "./live-origin.js";
/** Dedicated Muse mode reuses only OAuth lifecycle; it exposes no MCP executor. */
export function museOAuth(db:Db,publicOrigin?: LiveOrigin<string | undefined>, freshSetup?: MuseFreshSetup) {
  return createPublicMcpOAuth(db,livePublicMcpConfig(()=>musePublicOrigin(publicOrigin),MUSE_RESOURCE_PATH),{mode:"muse_agent", freshSetup});
}
