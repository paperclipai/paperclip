import type { UIAdapterModule } from "../types";
import {
  parseAtomCodeStdoutLine,
  buildAtomCodeLocalConfig,
} from "@paperclipai/adapter-atomcode-local/ui";
import { AtomCodeLocalConfigFields } from "./config-fields";

export const atomCodeLocalUIAdapter: UIAdapterModule = {
  type: "atomcode_local",
  label: "AtomCode",
  parseStdoutLine: parseAtomCodeStdoutLine,
  ConfigFields: AtomCodeLocalConfigFields,
  buildAdapterConfig: buildAtomCodeLocalConfig,
};
