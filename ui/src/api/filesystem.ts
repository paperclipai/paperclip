import type { DirectoryListing } from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const filesystemApi = {
  listDirectories: (path?: string | null, showHidden = false, options?: RequestOptions) => {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (showHidden) params.set("showHidden", "true");
    const query = params.toString();
    const url = `/filesystem/directories${query ? `?${query}` : ""}`;
    return options ? api.get<DirectoryListing>(url, options) : api.get<DirectoryListing>(url);
  },
};
