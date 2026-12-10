import { createServer, type RequestListener, type ServerOptions } from "node:http";
import { setupPluginApiWebSocketServer } from "../realtime/plugin-api-ws.js";
import { setupRunnerPrpWebSocketServer } from "../realtime/runner-prp-ws.js";
import { registerLocalRuntimeApiServer } from "../runtime-api.js";

import { normalizeDeploymentBasePath, stripDeploymentBasePath } from "@paperclipai/shared/deployment-base-path";

/** Create the HTTP listener used by both production and custom launchers. */
export function createPaperclipHttpServer(
  listener: RequestListener,
  options: { apiUrl: string; httpOptions?: ServerOptions },
) {
  const prefix = normalizeDeploymentBasePath(process.env.PAPERCLIP_BASE_PATH);
  const stripPrefix = (request: Parameters<RequestListener>[0]) => {
    if (request.url) request.url = stripDeploymentBasePath(request.url, prefix);
  };
  const server = createServer(options.httpOptions ?? {}, (request, response) => {
    stripPrefix(request);
    listener(request, response);
  });
  if (prefix) server.prependListener("upgrade", stripPrefix);
  registerLocalRuntimeApiServer(server);
  // Native execution uses the listener even when a launcher has no browser
  // realtime connection. Register it before any run can be admitted.
  setupRunnerPrpWebSocketServer(server);
  setupPluginApiWebSocketServer(server, listener);
  return server;
}
