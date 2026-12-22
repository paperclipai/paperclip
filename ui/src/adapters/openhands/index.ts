import type { UIAdapterModule } from "../types";
import { SchemaConfigFields } from "../schema-config-fields";
import { buildOpenHandsConfig } from "./build-config";
import { parseOpenHandsStdoutLine } from "./parse-stdout";

export const openHandsUIAdapter: UIAdapterModule = {
  type: "openhands_agent_server",
  label: "OpenHands",
  parseStdoutLine: parseOpenHandsStdoutLine,
  ConfigFields: SchemaConfigFields,
  buildAdapterConfig: buildOpenHandsConfig,
};
