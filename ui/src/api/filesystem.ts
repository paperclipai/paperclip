import type { DirectoryListing } from "@paperclipai/shared";
import { api } from "./client";

export const filesystemApi = {
  listDirectories: (path?: string | null, showHidden = false) => {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (showHidden) params.set("showHidden", "true");
    const query = params.toString();
    return api.get<DirectoryListing>(`/filesystem/directories${query ? `?${query}` : ""}`);
  },
};
