import type {
  InstanceExperimentalSettingsWithManaged,
  InstanceGeneralSettings,
  InstanceSettings,
  PatchInstanceSettings,
  PatchInstanceGeneralSettings,
  PatchInstanceExperimentalSettings,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const instanceSettingsApi = {
  get: (options?: RequestOptions) =>
    api.get<InstanceSettings>("/instance/settings", options),
  update: (patch: PatchInstanceSettings) =>
    api.patch<InstanceSettings>("/instance/settings", patch),
  getGeneral: (options?: RequestOptions) =>
    api.get<InstanceGeneralSettings>("/instance/settings/general", options),
  updateGeneral: (patch: PatchInstanceGeneralSettings) =>
    api.patch<InstanceGeneralSettings>("/instance/settings/general", patch),
  getExperimental: (options?: RequestOptions) =>
    api.get<InstanceExperimentalSettingsWithManaged>("/instance/settings/experimental", options),
  updateExperimental: (patch: PatchInstanceExperimentalSettings) =>
    api.patch<InstanceExperimentalSettingsWithManaged>("/instance/settings/experimental", patch),
};
