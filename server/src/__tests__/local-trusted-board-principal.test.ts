import { describe, expect, it } from "vitest";
import { authUsers, companies, companyMemberships, instanceUserRoles } from "@paperclipai/db";
import { ensureLocalTrustedBoardPrincipal } from "../index.js";

function createConcurrentRaceDb(companyIds: string[]) {
  const users = new Map<string, Record<string, unknown>>();
  const roles = new Map<string, Record<string, unknown>>();
  const memberships = new Map<string, Record<string, unknown>>();

  // Synchronize two concurrent callers across each select barrier so both observe
  // "row missing" before either executes its insert (the exact multi-worker boot race).
  const barriers = new Map<unknown, { count: number; release: () => void; promise: Promise<void> }>();
  function awaitBarrier(table: unknown) {
    let entry = barriers.get(table);
    if (!entry) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      entry = { count: 0, release, promise };
      barriers.set(table, entry);
    }
    entry.count += 1;
    if (entry.count === 2) {
      barriers.delete(table);
      entry.release();
    }
    return entry.promise;
  }

  function insertRow(table: unknown, values: Record<string, unknown>, ignoreConflict: boolean) {
    if (table === authUsers) {
      const key = String(values.id);
      if (users.has(key)) {
        if (ignoreConflict) return;
        throw Object.assign(new Error('duplicate key value violates unique constraint "auth_users_pkey"'), {
          code: "23505",
        });
      }
      users.set(key, values);
      return;
    }
    if (table === instanceUserRoles) {
      const key = `${String(values.userId)}:${String(values.role)}`;
      if (roles.has(key)) {
        if (ignoreConflict) return;
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "instance_user_roles_user_role_unique_idx"'),
          { code: "23505" },
        );
      }
      roles.set(key, values);
      return;
    }
    if (table === companyMemberships) {
      const key = `${String(values.companyId)}:${String(values.principalType)}:${String(values.principalId)}`;
      if (memberships.has(key)) {
        if (ignoreConflict) return;
        throw Object.assign(
          new Error(
            'duplicate key value violates unique constraint "company_memberships_company_principal_unique_idx"',
          ),
          { code: "23505" },
        );
      }
      memberships.set(key, values);
      return;
    }
    throw new Error(`unexpected insert table: ${String(table)}`);
  }

  const db = {
    select() {
      return {
        from(table: unknown) {
          if (table === companies) {
            return Promise.resolve(companyIds.map((id) => ({ id })));
          }
          return {
            async where() {
              await awaitBarrier(table);
              if (table === authUsers) return users.size > 0 ? [{ id: "local-board" }] : [];
              if (table === instanceUserRoles) return roles.size > 0 ? [{ id: "role-1" }] : [];
              if (table === companyMemberships) return [];
              return [];
            },
          };
        },
      };
    },
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          let ignoreConflict = false;
          const builder = {
            onConflictDoNothing() {
              ignoreConflict = true;
              return builder;
            },
            then(onFulfilled: (value: undefined) => unknown, onRejected?: (reason: unknown) => unknown) {
              return Promise.resolve()
                .then(() => {
                  insertRow(table, values, ignoreConflict);
                  return undefined;
                })
                .then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
      };
    },
  };

  return { db, users, roles, memberships };
}

describe("ensureLocalTrustedBoardPrincipal", () => {
  it("survives concurrent boots without unique-constraint crashes across authUsers, instanceUserRoles, and companyMemberships", async () => {
    const race = createConcurrentRaceDb(["company-1"]);

    await Promise.all([
      ensureLocalTrustedBoardPrincipal(race.db),
      ensureLocalTrustedBoardPrincipal(race.db),
    ]);

    expect(race.users.size).toBe(1);
    expect(race.roles.size).toBe(1);
    expect(race.memberships.size).toBe(1);
  });
});
