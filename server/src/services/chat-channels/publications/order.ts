import {
  and,
  eq,
  inArray,
  lt,
  not,
  or,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn } from "drizzle-orm/pg-core";
import { isDeferredSlackFormEnrollmentPublication } from "../slack/form-owner.js";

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

const OPEN_PUBLICATION_STATES = [
  "pending",
  "retry",
  "streaming",
  "delivery_unknown",
] as const;

function publicationTransportOrderKey(table: PublicationOrderTable) {
  return sql<string>`coalesce(${table.payload}->'transportPart'->>'orderKey', ${table.id}::text)`;
}

function publicationPrecedes(
  earlier: PublicationOrderTable,
  later: PublicationOrderTable,
) {
  return or(
    lt(earlier.createdAt, later.createdAt),
    and(
      eq(earlier.createdAt, later.createdAt),
      lt(
        publicationTransportOrderKey(earlier),
        publicationTransportOrderKey(later),
      ),
    ),
  );
}

function earlierPublicationBlocksLater(
  earlier: PublicationBlockingTable,
  later: PublicationOrderTable,
) {
  return and(
    publicationPrecedes(earlier, later),
    inArray(earlier.state, [...OPEN_PUBLICATION_STATES]),
    // A Slack form waiting on enrollment does not hold back unrelated replies
    // in the same conversation while its retry deadline is pending; once
    // enrollment wakes it (nextAttemptAt = null) or for the same interaction,
    // normal FIFO ordering still applies.
    not(
      and(
        isDeferredSlackFormEnrollmentPublication(earlier),
        sql`(${later.payload}->>'interactionId') is distinct from (${earlier.payload}->>'interactionId')`,
      ),
    ),
  );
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
  return and(
    or(
      lt(earlier.createdAt, later.createdAt),
      and(
        eq(earlier.createdAt, later.createdAt),
        lt(publicationTransportOrderKey(earlier), laterOrderKey),
      ),
    ),
    inArray(earlier.state, [...OPEN_PUBLICATION_STATES]),
    not(
      and(
        isDeferredSlackFormEnrollmentPublication(earlier),
        sql`(${laterInteractionId}::text) is distinct from (${earlier.payload}->>'interactionId')`,
      ),
    ),
  );
}

export {
  publicationTransportOrderKey,
  publicationPrecedes,
  earlierPublicationBlocksLater,
  earlierPublicationBlocksRow,
};
