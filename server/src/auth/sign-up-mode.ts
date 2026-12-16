import { AUTH_SIGN_UP_MODES, type AuthSignUpMode } from "@paperclipai/shared";

export const AUTH_SIGN_UP_ENV = "PAPERCLIP_AUTH_SIGN_UP";
export const LEGACY_AUTH_DISABLE_SIGN_UP_ENV = "PAPERCLIP_AUTH_DISABLE_SIGN_UP";

function isAuthSignUpMode(value: string): value is AuthSignUpMode {
  return (AUTH_SIGN_UP_MODES as readonly string[]).includes(value);
}

export function resolveAuthSignUpMode(input: {
  envSignUp: string | undefined;
  envDisableSignUp: string | undefined;
  fileSignUp: AuthSignUpMode | undefined;
  fileDisableSignUp: boolean | undefined;
}): AuthSignUpMode {
  const envSignUp = input.envSignUp?.trim().toLowerCase();
  if (envSignUp) {
    if (!isAuthSignUpMode(envSignUp)) {
      throw new Error(
        `${AUTH_SIGN_UP_ENV} must be one of ${AUTH_SIGN_UP_MODES.join(", ")} (got "${input.envSignUp}")`,
      );
    }
    return envSignUp;
  }
  if (input.envDisableSignUp === "true") return "disabled";
  if (input.fileSignUp) return input.fileSignUp;
  if (input.envDisableSignUp !== undefined) {
    return "open";
  }
  return input.fileDisableSignUp ? "disabled" : "open";
}
