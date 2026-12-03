import type { UIAdapterModule } from "../types";
import { buildMcodeLocalConfig, parseMcodeStdoutLine } from "@paperclipai/adapter-mcode-local/ui";
import { McodeLocalConfigFields } from "./config-fields";

export const mcodeLocalUIAdapter: UIAdapterModule = {
  type: "mcode_local",
  label: "MiniMax Code",
  parseStdoutLine: parseMcodeStdoutLine,
  ConfigFields: McodeLocalConfigFields,
  buildAdapterConfig: buildMcodeLocalConfig,
};
