import type { Db } from "@2kfi/db";
import { MUSE_RESOURCE_PATH } from "@2kfi/shared";
import { createPublicMcpOAuth } from "./public-mcp/oauth.js";
import { musePublicOrigin } from "./muse-setup.js";
/** Dedicated Muse mode reuses only OAuth lifecycle; it exposes no MCP executor. */
export function museOAuth(db:Db,publicOrigin?:string) {
  const origin=musePublicOrigin(publicOrigin);
  return createPublicMcpOAuth(db,{origin,resource:origin+MUSE_RESOURCE_PATH},{mode:"muse_agent"});
}
