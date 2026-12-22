export interface DirectoryListingEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  entries: DirectoryListingEntry[];
  truncated: boolean;
}
