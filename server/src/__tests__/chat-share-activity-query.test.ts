import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { privateChatActivityCondition } from "../services/chat-share-activity.js";

const dialect = new PgDialect();
const VIEWER = "user-1";

function render(viewerUserId?: string | null) {
  return dialect.sqlToQuery(privateChatActivityCondition(viewerUserId)).sql.replace(/\s+/g, " ").trim();
}

describe("privateChatActivityCondition", () => {
  it("reads the details of a row only after the narrow columns say it is a share of another person", () => {
    const statement = render(VIEWER);

    // CASE takes its branches in order, so an ordinary row returns at the
    // first branch and its details are never unpacked. OR gives no such order.
    expect(statement).toMatch(/^\(?case when "activity_log"\."entity_type" not in \('chat_share'\) then true /i);
    expect(statement).toMatch(/ when "activity_log"\."actor_type" = 'user' and "activity_log"\."actor_id" = \$1 then true else /i);
    expect(statement).toMatch(/ end\)?$/i);

    const detailsReads = [...statement.matchAll(/"details"/g)];
    expect(detailsReads).toHaveLength(1);
    expect(detailsReads[0]!.index).toBeGreaterThan(statement.toLowerCase().lastIndexOf(" else "));
    expect(statement.slice(0, statement.toLowerCase().lastIndexOf(" else "))).not.toMatch(/\bor\b/i);
  });

  it("does not read details at all when there is no viewer", () => {
    for (const viewer of [null, undefined]) {
      const statement = render(viewer);
      expect(statement).toMatch(/"entity_type" not in \('chat_share'\)/i);
      expect(statement).not.toMatch(/"details"/);
    }
  });
});
