import { agentWakeupRequests } from "@paperclipai/db";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { interruptedLegacyWake } from "../services/heartbeat/deferred-receipt-work.js";

describe("deferred receipt interrupted legacy wake", () => {
  it("binds the run subquery to the outer wakeup request in a single-table selection", () => {
    const { sql } = new QueryBuilder()
      .select({ id: agentWakeupRequests.id, interruptedLegacy: interruptedLegacyWake() })
      .from(agentWakeupRequests)
      .toSQL();
    const text = sql.replace(/\s+/g, " ");
    expect(text).toContain(`r.company_id = "agent_wakeup_requests"."company_id"`);
    expect(text).toContain(`r.agent_id = "agent_wakeup_requests"."agent_id"`);
    expect(text).toContain(`= "agent_wakeup_requests"."id"::text`);
    expect(text).not.toContain(`r.company_id = "company_id"`);
  });
});
