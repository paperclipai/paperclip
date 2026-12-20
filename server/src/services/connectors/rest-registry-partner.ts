import type { RestConnector } from "./rest-registry.js";
import {
  HIGHTOUCH_TOOLS,
  hightouchClient,
  hightouchRisk,
  isCurrentHightouchCatalogEntry,
  isHightouchConnection,
} from "./hightouch/index.js";
import {
  MONDAY_TOOLS,
  isCurrentMondayCatalogEntry,
  isMondayConnection,
  mondayClient,
  mondayRisk,
} from "./monday/index.js";

export const PARTNER_REST_CONNECTORS: RestConnector[] = [
  {
    sourceTemplateKey: "hightouch",
    name: "Hightouch",
    matches: isHightouchConnection,
    tools: HIGHTOUCH_TOOLS,
    risk: hightouchRisk,
    isCurrent: isCurrentHightouchCatalogEntry,
    client: (_connection, headers, request, signal, deadlineAt) =>
      hightouchClient(headers, request, signal, deadlineAt),
  },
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
