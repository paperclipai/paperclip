import type { UIAdapterModule } from "../types";
import { parseAcpxStdoutLine } from "@paperclipai/adapter-utils/acpx-engine/ui";
import { buildMcodeLocalConfig } from "./build-config";
import { McodeLocalConfigFields } from "./config-fields";

export const mcodeLocalUIAdapter: UIAdapterModule = {
  type: "mcode_local",
  label: "MiniMax Code",
  parseStdoutLine: parseAcpxStdoutLine,
  ConfigFields: McodeLocalConfigFields,
  buildAdapterConfig: buildMcodeLocalConfig,
};
