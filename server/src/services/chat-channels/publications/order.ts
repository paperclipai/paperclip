import {
  and,
  eq,
  inArray,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { type AnyPgColumn } from "drizzle-orm/pg-core";
import { isDeferredSlackFormEnrollmentPublication } from "../slack/form-enrollment-wait.js";

type PublicationOrderTable = {
  createdAt: AnyPgColumn;
  id: AnyPgColumn;
  payload: AnyPgColumn;
};

type PublicationBlockingTable = PublicationOrderTable & {
  state: AnyPgColumn;
  redactedError: AnyPgColumn;
  nextAttemptAt: AnyPgColumn;
};

type LaterPublicationRef = {
  createdAt: AnyPgColumn | Date;
  transportOrderKey: SQL<string> | string;
  interactionId: SQL<string | null>;
};

const OPEN_PUBLICATION_STATES = [
  "pending",
  "retry",
  "streaming",
  "delivery_unknown",
] as const;

function publicationTransportOrderKey(table: PublicationOrderTable) {
  return sql<string>`coalesce(${table.payload}->'transportPart'->>'orderKey', ${table.id}::text)`;
}

function earlierPublicationBlocksTarget(
  earlier: PublicationBlockingTable,
  later: LaterPublicationRef,
) {
  return and(
    or(
      lt(earlier.createdAt, later.createdAt),
      and(
        eq(earlier.createdAt, later.createdAt),
        lt(publicationTransportOrderKey(earlier), later.transportOrderKey),
      ),
    ),
    inArray(earlier.state, [...OPEN_PUBLICATION_STATES]),
    // A Slack form waiting on enrollment does not hold back unrelated replies
    // in the same conversation while its retry deadline is pending; once
    // enrollment wakes it (nextAttemptAt = null) or for the same interaction,
    // normal FIFO ordering still applies.
    sql<boolean>`not (coalesce(${isDeferredSlackFormEnrollmentPublication(earlier)}, false) and (${later.interactionId}) is distinct from (${earlier.payload}->>'interactionId'))`,
  );
}

function earlierPublicationBlocksLater(
  earlier: PublicationBlockingTable,
  later: PublicationOrderTable,
) {
  return earlierPublicationBlocksTarget(earlier, {
    createdAt: later.createdAt,
    transportOrderKey: publicationTransportOrderKey(later),
    interactionId: sql<string | null>`${later.payload}->>'interactionId'`,
  });
}

function earlierPublicationBlocksRow(
  earlier: PublicationBlockingTable,
  later: {
    createdAt: Date;
    id: string;
    payload: {
      interactionId?: string;
      transportPart?: { orderKey?: string };
    };
  },
) {
  const laterOrderKey = later.payload.transportPart?.orderKey ?? later.id;
  const laterInteractionId = later.payload.interactionId ?? null;
  return earlierPublicationBlocksTarget(earlier, {
    createdAt: later.createdAt,
    transportOrderKey: laterOrderKey,
    interactionId: sql<string | null>`${laterInteractionId}::text`,
  });
}

export {
  publicationTransportOrderKey,
  earlierPublicationBlocksLater,
  earlierPublicationBlocksRow,
};
