export const COMPUTER_FILE_UPLOAD_CONTENT_ENCODINGS = ["identity", "gzip"] as const;

export type ComputerFileUploadContentEncoding =
  (typeof COMPUTER_FILE_UPLOAD_CONTENT_ENCODINGS)[number];

export const DEFAULT_COMPUTER_FILE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

export type ComputerFileUploadTarget = "s3_presigned" | "local_stream";

export interface CreateComputerFileUploadSessionResponse {
  transferId: string;
  uploadUrl: string;
  uploadMethod: "PUT";
  uploadHeaders: Record<string, string>;
  uploadTarget: ComputerFileUploadTarget;
  remotePath: string;
  sizeBytes: number;
  sha256: string;
  contentEncoding: ComputerFileUploadContentEncoding;
  overwrite: boolean;
  expiresAt: string;
}

export interface CommitComputerFileUploadResponse {
  status: "committed";
  transferId: string;
  remotePath: string;
  sizeBytes: number;
  sha256: string;
}
