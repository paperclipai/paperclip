import type { RequestHandler } from "express";

/**
 * Email/password sign-up, sign-in and password reset stay open by default.
 * A deployment whose identity comes from somewhere else closes them with
 * `PAPERCLIP_AUTH_DISABLE_PASSWORD=true`.
 */
export function isPasswordAuthDisabled(env: Record<string, string | undefined> = process.env): boolean {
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
