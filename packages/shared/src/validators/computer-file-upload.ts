import { z } from "zod";
import { COMPUTER_FILE_UPLOAD_CONTENT_ENCODINGS } from "../types/computer-file-upload.js";

export const computerFileUploadContentEncodingSchema = z.enum(
  COMPUTER_FILE_UPLOAD_CONTENT_ENCODINGS,
);

export const createComputerFileUploadSessionSchema = z.object({
  remotePath: z.string().min(1, "remotePath is required").max(4096, "remotePath is too long"),
  sizeBytes: z.number().int().positive("sizeBytes must be a positive integer"),
  transferSizeBytes: z.number().int().positive("transferSizeBytes must be a positive integer").optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, "sha256 must be a 64-character hex string")
    .transform((value) => value.toLowerCase()),
  contentEncoding: computerFileUploadContentEncodingSchema.default("identity"),
  overwrite: z.boolean().default(false),
});

export type CreateComputerFileUploadSessionInput = z.infer<
  typeof createComputerFileUploadSessionSchema
>;
