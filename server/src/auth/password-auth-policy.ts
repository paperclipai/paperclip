import type { RequestHandler } from "express";
import { isCloudManagedInstance, type CloudInstanceEnv } from "../services/cloud-instance.js";

/**
 * Email/password sign-up and sign-in are a self-hosted feature. A
 * Cloud-managed instance takes its identity from the control plane, so its
 * password routes stay closed. Self-hosted operators can also close them with
 * `PAPERCLIP_AUTH_DISABLE_PASSWORD=true`.
 */
export function isPasswordAuthDisabled(env: CloudInstanceEnv = process.env): boolean {
  if (isCloudManagedInstance(env)) return true;
  return env.PAPERCLIP_AUTH_DISABLE_PASSWORD?.trim().toLowerCase() === "true";
}

const PASSWORD_AUTH_PATHS = [
  /^\/sign-up(?:\/|$)/,
  /^\/sign-in\/email$/,
  /^\/sign-in\/username$/,
  /^\/forget-password(?:\/|$)/,
  /^\/request-password-reset$/,
  /^\/reset-password(?:\/|$)/,
  /^\/change-password$/,
  /^\/set-password$/,
  /^\/verify-password$/,
];

/** `path` is relative to the `/api/auth` mount, e.g. `/sign-in/email`. */
export function isPasswordAuthPath(path: string): boolean {
  const normalized = path.replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
  return PASSWORD_AUTH_PATHS.some((pattern) => pattern.test(normalized));
}

/** Mounted at `/api/auth`, ahead of the auth handler. */
export function passwordAuthGuard(input: { disabled: boolean }): RequestHandler {
  return (req, res, next) => {
    if (input.disabled && isPasswordAuthPath(req.path)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  };
}
