import type { HttpError } from "../errors.js";
import { isSecretProviderClientError } from "./types.js";

const outages = new WeakSet<HttpError>();

/**
 * True when a secret provider error means a company's remote vault could not
 * be reached (connection timeout, DNS failure, reset). Only AWS Secrets
 * Manager classifies network failures this way; the local encrypted provider
 * uses the same code for local key I/O, which is a server fault.
 */
export function isRemoteSecretProviderOutageCause(error: unknown): boolean {
  return (
    isSecretProviderClientError(error) &&
    error.provider === "aws_secrets_manager" &&
    error.code === "provider_unavailable"
  );
}

/** Record that this HTTP error answers an unreachable remote secret vault. */
export function markRemoteSecretProviderOutage(error: HttpError): HttpError {
  outages.add(error);
  return error;
}

/** The vault region or its network path is down; this is not a Paperclip fault. */
export function isRemoteSecretProviderOutage(error: unknown): boolean {
  return typeof error === "object" && error !== null && outages.has(error as HttpError);
}
