// Backwards-compatible entry point for SigV4 presigned URL helpers.
// Shared short-lived transfer capability validation now lives in
// `./transfer-capabilities.js`.
export {
  containsSigV4PresignedUrl,
  isSigV4PresignedQuery,
  protectTransferCapabilityUrlParameters as protectSigV4PresignedUrlParameters,
} from "./transfer-capabilities.js";
