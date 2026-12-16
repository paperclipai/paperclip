import type { RequestHandler } from "express";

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

export function isPasswordAuthPath(path: string): boolean {
  const normalized = path.replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
  return PASSWORD_AUTH_PATHS.some((pattern) => pattern.test(normalized));
}

export function passwordAuthGuard(input: { disabled: boolean }): RequestHandler {
  return (req, res, next) => {
    if (input.disabled && isPasswordAuthPath(req.path)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  };
}
