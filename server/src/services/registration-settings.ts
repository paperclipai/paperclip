import { instanceSettings, type Db } from "@paperclipai/db";
import { AUTH_SIGN_UP_MODES, type AuthSignUpMode, type DeploymentMode } from "@paperclipai/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { isPasswordAuthDisabled } from "../auth/password-auth-policy.js";
import { isCloudManagedInstance } from "./cloud-instance.js";

const REGISTRATION_KEY = "registration:v1";
const modeSchema = z.enum(AUTH_SIGN_UP_MODES);

export type RegistrationConfig = {
  deploymentMode: DeploymentMode;
  authSignUpMode: AuthSignUpMode;
  authSignUpManaged: boolean;
  passwordAuthDisabled?: boolean;
};

export type RegistrationPolicy = { locked: true; mode: AuthSignUpMode } | { locked: false };

export function registrationPolicy(config: RegistrationConfig): RegistrationPolicy | undefined {
  if (config.deploymentMode !== "authenticated" || isCloudManagedInstance()) return undefined;
  if (config.passwordAuthDisabled || isPasswordAuthDisabled()) return { locked: true, mode: "disabled" };
  if (config.authSignUpManaged !== false) return { locked: true, mode: config.authSignUpMode };
  return { locked: false };
}

export async function readRegistrationMode(db: Pick<Db, "select">): Promise<AuthSignUpMode> {
  const [row] = await db.select({ general: instanceSettings.general }).from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, REGISTRATION_KEY));
  return row ? modeSchema.parse(row.general.registrationMode) : "open";
}

export async function writeRegistrationMode(db: Pick<Db, "insert">, mode: AuthSignUpMode) {
  const general = { registrationMode: modeSchema.parse(mode) };
  await db.insert(instanceSettings).values({ singletonKey: REGISTRATION_KEY, general })
    .onConflictDoUpdate({ target: instanceSettings.singletonKey, set: { general, updatedAt: new Date() } });
}
