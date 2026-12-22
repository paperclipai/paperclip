import type { UIAdapterModule } from "../types";
import {
  parseVibeStdoutLine,
  createVibeStdoutParser,
  buildVibeLocalConfig,
} from "@paperclipai/adapter-vibe-local/ui";
import { VibeLocalConfigFields } from "./config-fields";

export const vibeLocalUIAdapter: UIAdapterModule = {
  type: "vibe_local",
  label: "Vibe",
  parseStdoutLine: parseVibeStdoutLine,
  createStdoutParser: createVibeStdoutParser,
  ConfigFields: VibeLocalConfigFields,
  buildAdapterConfig: buildVibeLocalConfig,
};
