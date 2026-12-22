import { z } from "zod";

export const directoryListingQuerySchema = z.object({
  path: z.string().max(4096).optional(),
  showHidden: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
});

export type DirectoryListingQuery = z.infer<typeof directoryListingQuerySchema>;
