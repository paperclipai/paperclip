import type { RestConnector } from "./rest-registry.js";
import {
  MONDAY_TOOLS,
  isCurrentMondayCatalogEntry,
  isMondayConnection,
  mondayClient,
  mondayRisk,
} from "./monday/index.js";

export const PARTNER_REST_CONNECTORS: RestConnector[] = [
  {
    sourceTemplateKey: "monday",
    name: "monday.com",
    matches: isMondayConnection,
    tools: MONDAY_TOOLS,
    risk: mondayRisk,
    isCurrent: isCurrentMondayCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      mondayClient(headers, request, signal, deadlineAt),
  },
];
