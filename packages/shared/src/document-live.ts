import { z } from "zod";

export const DOCUMENT_LIVE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const DOCUMENT_LIVE_MAX_STEPS = 2_000;

export const DOCUMENT_LIVE_MAX_LINEAGE = 20;
export const DOCUMENT_LIVE_MAX_SEED_STEPS = 400;

export const DOCUMENT_LIVE_MODES = ["editing", "viewing", "suggesting"] as const;
export type DocumentLiveMode = (typeof DOCUMENT_LIVE_MODES)[number];

const versionSchema = z.number().int().nonnegative();
export const documentLiveStampSchema = z.object({ epoch: z.string().guid(), version: versionSchema }).strict();
export const documentLiveTypedStampSchema = documentLiveStampSchema.extend({ windowId: z.string().guid() }).strict();
const lineageStampSchema = documentLiveStampSchema.extend({ windowId: z.string().guid().optional() }).strict();
const jsonObjectSchema = z.record(z.string(), z.unknown());
const selectionSchema = z.object({
  anchor: z.number().int().nonnegative(),
  head: z.number().int().nonnegative(),
}).strict();

export const documentLiveClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("join"),
    clientId: z.string().guid(),
    schema: z.string().min(1).max(64),
    mode: z.enum(DOCUMENT_LIVE_MODES),
    at: documentLiveStampSchema.nullable(),
  }).strict(),
  z.object({
    type: z.literal("seed"),
    at: documentLiveStampSchema.nullable(),
    lineage: z.array(lineageStampSchema).max(DOCUMENT_LIVE_MAX_LINEAGE),
    doc: jsonObjectSchema,
    steps: z.array(jsonObjectSchema).max(DOCUMENT_LIVE_MAX_SEED_STEPS),
    clientIds: z.array(z.string().guid()).max(DOCUMENT_LIVE_MAX_SEED_STEPS),
    merges: z.array(z.boolean()).max(DOCUMENT_LIVE_MAX_SEED_STEPS),
    savedVersion: versionSchema.nullable(),
    revisionId: z.string().guid(),
    hasDraft: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal("steps"),
    version: versionSchema,
    steps: z.array(jsonObjectSchema).min(1).max(DOCUMENT_LIVE_MAX_STEPS),
    selection: selectionSchema.nullable(),
    isMerge: z.boolean(),
  }).strict(),
  z.object({
    type: z.literal("presence"),
    version: versionSchema,
    selection: selectionSchema.nullable(),
    mode: z.enum(DOCUMENT_LIVE_MODES),
  }).strict(),
  z.object({ type: z.literal("include"), version: versionSchema, revisionId: z.string().guid() }).strict(),
  z.object({ type: z.literal("snapshot"), version: versionSchema, doc: jsonObjectSchema }).strict(),
]);

export type DocumentLiveClientMessage = z.infer<typeof documentLiveClientMessageSchema>;
export type DocumentLiveSelection = z.infer<typeof selectionSchema>;
export type DocumentLiveStep = Record<string, unknown>;

export interface DocumentLivePeer {
  id: string;
  userId: string;
  name: string;
  imageUrl: string | null;
  color: number;
  mode: DocumentLiveMode;
}

export interface DocumentLiveRevision {
  id: string;
  number: number;
  body: string;
}

export type DocumentLiveStamp = z.infer<typeof documentLiveStampSchema>;
export type DocumentLiveLineageStamp = z.infer<typeof lineageStampSchema>;
export type DocumentLiveTypedStamp = z.infer<typeof documentLiveTypedStampSchema>;

export interface DocumentLiveTypedText {
  revisionNumber: number;
  version: number;
  windowId: string;
}

export type DocumentLiveServerMessage =
  | { type: "welcome"; self: DocumentLivePeer; peers: DocumentLivePeer[]; canWrite: boolean }
  | { type: "access"; canWrite: boolean }
  | { type: "seed" }
  | {
    type: "state";
    epoch: string;
    version: number;
    lineage: DocumentLiveLineageStamp[];
    doc: Record<string, unknown> | null;
    steps: DocumentLiveStep[];
    clientIds: string[];
    merges: boolean[];
    savedVersion: number;
    receivedVersion: number;
    included: DocumentLiveRevision;
    saverId: string | null;
  }
  | { type: "ack"; version: number }
  | { type: "rejected"; version: number; reason: "behind" | "read_only" }
  | {
    type: "steps";
    version: number;
    from: string;
    steps: DocumentLiveStep[];
    selection: DocumentLiveSelection | null;
    isMerge: boolean;
  }
  | { type: "cursor"; id: string; version: number; selection: DocumentLiveSelection | null }
  | { type: "peer"; peer: DocumentLivePeer }
  | { type: "left"; id: string }
  | { type: "saver"; id: string | null }
  | { type: "included"; savedVersion: number; revision: DocumentLiveRevision }
  | { type: "changed"; revisionNumber: number; typed: DocumentLiveTypedText | null }
  | { type: "snapshot" }
  | { type: "reset" };
