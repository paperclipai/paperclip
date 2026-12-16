
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { invites, type Db } from "@paperclipai/db";
import {
  AUTH_SIGN_UP_INVITE_TOKEN_HEADER,
  AUTH_SIGN_UP_REQUIRES_INVITE_CODE,
  type AuthSignUpMode,
} from "@paperclipai/shared";
import { inviteState } from "../lib/invite-state.js";

type InviteRow = typeof invites.$inferSelect;

export const INVITE_SIGN_UP_TOKEN_HEADER = AUTH_SIGN_UP_INVITE_TOKEN_HEADER;

export const SIGN_UP_REQUIRES_INVITE_CODE = AUTH_SIGN_UP_REQUIRES_INVITE_CODE;

export const SIGN_UP_REQUIRES_INVITE_MESSAGE =
  "Sign-up on this instance is by invitation only. Open a valid invite link to create an account.";

export type InviteSignUpDecision =
  | { allowed: true; reason: "not_invite_mode" | "valid_invite" }
  | { allowed: false; reason: "missing_token" | "invalid_invite" };

export function hashInviteSignUpToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function normalizeInviteSignUpToken(value: string | null | undefined): string | null {
  const token = value?.trim();
  return token ? token : null;
}

export function evaluateInviteSignUp(input: {
  mode: AuthSignUpMode;
  token: string | null;
  invite: InviteRow | null;
  now?: number;
}): InviteSignUpDecision {
  if (input.mode !== "invite") return { allowed: true, reason: "not_invite_mode" };
  if (!normalizeInviteSignUpToken(input.token)) return { allowed: false, reason: "missing_token" };
  const invite = input.invite;
  if (
    !invite ||
    Boolean(invite.registeredUserId) ||
    inviteState(invite, input.now ?? Date.now()) !== "active" ||
    invite.allowedJoinTypes === "agent"
  ) {
    return { allowed: false, reason: "invalid_invite" };
  }
  return { allowed: true, reason: "valid_invite" };
}

export async function loadInviteBySignUpToken(db: Db, token: string): Promise<InviteRow | null> {
  return db
    .select()
    .from(invites)
    .where(eq(invites.tokenHash, hashInviteSignUpToken(token)))
    .then((rows) => rows[0] ?? null);
}

export async function checkInviteSignUp(
  db: Db,
  input: { mode: AuthSignUpMode; token: string | null | undefined; now?: number },
): Promise<InviteSignUpDecision> {
  if (input.mode !== "invite") return { allowed: true, reason: "not_invite_mode" };
  const token = normalizeInviteSignUpToken(input.token);
  if (!token) return { allowed: false, reason: "missing_token" };
  const invite = await loadInviteBySignUpToken(db, token);
  return evaluateInviteSignUp({ mode: input.mode, token, invite, now: input.now });
}

export function inviteSignUpRejectedError() {
  return APIError.from("FORBIDDEN", {
    code: SIGN_UP_REQUIRES_INVITE_CODE,
    message: SIGN_UP_REQUIRES_INVITE_MESSAGE,
  });
}

export async function assertInviteSignUpAllowed(
  db: Db,
  input: { mode: AuthSignUpMode; headers: Headers | null | undefined },
): Promise<void> {
  const decision = await checkInviteSignUp(db, {
    mode: input.mode,
    token: input.headers?.get(INVITE_SIGN_UP_TOKEN_HEADER),
  });
  if (!decision.allowed) throw inviteSignUpRejectedError();
}

export function inviteSignUpAuthOptions(db: Db, readMode?: () => Promise<AuthSignUpMode>) {
  const admissions = new WeakMap<Headers, string | null>();
  return {
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        const mode = readMode ? await readMode() : "invite";
        if (mode === "disabled") {
          throw APIError.from("FORBIDDEN", { code: "EMAIL_PASSWORD_SIGN_UP_DISABLED", message: "Registration is disabled." });
        }
        if (mode === "open" && ctx.headers) {
          admissions.set(ctx.headers, null);
          return;
        }
        const token = normalizeInviteSignUpToken(ctx.headers?.get(INVITE_SIGN_UP_TOKEN_HEADER));
        const invite = token ? await loadInviteBySignUpToken(db, token) : null;
        if (!ctx.headers || !invite || !evaluateInviteSignUp({ mode: "invite", token, invite }).allowed) {
          throw inviteSignUpRejectedError();
        }
        admissions.set(ctx.headers, invite.id);
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user: Record<string, unknown>, ctx: { headers?: Headers } | null) => {
            const id = ctx?.headers && admissions.get(ctx.headers);
            if (!ctx?.headers || id === undefined) throw inviteSignUpRejectedError();
            admissions.delete(ctx.headers);
            return { data: id === null ? user : { ...user, registrationInviteId: id } };
          },
        },
      },
    },
  };
}
