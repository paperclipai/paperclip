import { describe, expect, it } from "vitest";
import {
  duplicateSessionCookieCandidates,
  resolveBetterAuthSessionFromHeaders,
} from "../auth/better-auth.js";

const NAME = "__Secure-paperclip-default.session_token";

function fakeAuth(validToken: string) {
  return {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const cookie = headers.get("cookie") ?? "";
        const first = cookie
          .split(";")
          .map((part) => part.trim())
          .find((part) => part.startsWith(`${NAME}=`));
        const value = first?.slice(NAME.length + 1);
        if (value !== validToken) return null;
        return { session: { id: "s1", userId: "u1" }, user: { id: "u1", email: "a@b.c", name: "A" } };
      },
    },
  };
}

describe("duplicate session cookies", () => {
  it("resolves the fresh cookie when a stale one with the same name comes first", async () => {
    const headers = new Headers({ cookie: `${NAME}=stale; other=1; ${NAME}=fresh` });
    const resolved = await resolveBetterAuthSessionFromHeaders(fakeAuth("fresh"), headers);
    expect(resolved?.user.id).toBe("u1");
  });

  it("builds no candidates for a single session cookie", () => {
    expect(duplicateSessionCookieCandidates(new Headers({ cookie: `${NAME}=only; other=1` }))).toEqual([]);
  });

  it("keeps other cookies in each candidate", () => {
    const [candidate] = duplicateSessionCookieCandidates(
      new Headers({ cookie: `${NAME}=stale; other=1; ${NAME}=fresh` }),
    );
    expect(candidate.get("cookie")).toBe(`other=1; ${NAME}=fresh`);
  });

  it("stays signed out when no cookie is valid", async () => {
    const headers = new Headers({ cookie: `${NAME}=a; ${NAME}=b` });
    expect(await resolveBetterAuthSessionFromHeaders(fakeAuth("c"), headers)).toBeNull();
  });
});
