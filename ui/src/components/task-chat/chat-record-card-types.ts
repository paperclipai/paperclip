import type { RecordColumnKind } from "@paperclipai/shared";
import type { IndexedRecordOption } from "@/components/records/record-utils";

export type RecordMutationKind = "created" | "updated" | "archived" | "unchanged";

export interface ChatRecordDatabaseRef {
  path: string;
  name: string;
  singularName: string;
  href: string;
}

export interface ChatRecordRelationChip {
  id: string;
  title: string;
  href: string;
}

export interface ChatRecordPropertyValue {
  key: string;
  label: string;
  kind: RecordColumnKind;
  value?: string;
  option?: IndexedRecordOption;
  options?: IndexedRecordOption[];
  relations?: ChatRecordRelationChip[];
  mono?: boolean;
  externalUrl?: string;
}

export interface ChatRecordSummary {
  id: string;
  recordKey: string;
  title: string;
  href: string;
  database: ChatRecordDatabaseRef;
  status?: IndexedRecordOption;
  generation?: number;
  updatedAt?: string;
  updatedBy?: string;
  excerpt?: string;
  properties: ChatRecordPropertyValue[];
  linkedTasks?: Array<{
    identifier: string;
    title: string;
    href: string;
  }>;
}

export interface ChatRecordTableColumn {
  key: string;
  label: string;
  kind: RecordColumnKind;
  align?: "left" | "right";
  mono?: boolean;
}

export interface ChatRecordTableRow {
  id: string;
  recordKey: string;
  title: string;
  href: string;
  mutation?: RecordMutationKind;
  status?: IndexedRecordOption;
  cells: Record<
    string,
    {
      text?: string;
      option?: IndexedRecordOption;
      relation?: ChatRecordRelationChip;
      mono?: boolean;
    }
  >;
}

export interface ChatRecordFieldDiff {
  key: string;
  label: string;
  kind: RecordColumnKind;
  before?: {
    text?: string;
    option?: IndexedRecordOption;
    mono?: boolean;
  };
  after?: {
    text?: string;
    option?: IndexedRecordOption;
    mono?: boolean;
  };
  deltaLabel?: string;
}

export interface ChatRecordBulkGroup {
  id: string;
  database: ChatRecordDatabaseRef;
  tableHref?: string;
  createdCount: number;
  updatedCount: number;
  archivedCount: number;
  visibleCount?: number;
  columns: ChatRecordTableColumn[];
  rows: ChatRecordTableRow[];
  totalCount: number;
}

export interface ChatRecordRequirementCheck {
  id: string;
  label: string;
  satisfied: boolean;
  note?: string;
}

export interface ChatRecordAssetItem {
  id: string;
  title: string;
  href: string;
  thumbnailUrl: string;
  aspectLabel: string;
  mediaKind: "image" | "video";
  durationLabel?: string;
  status: IndexedRecordOption;
  waveLabel?: string;
}

export interface ChatRecordCleanupItem {
  id: string;
  title: string;
  databasePath: string;
  reason: string;
  replacedBy?: ChatRecordRelationChip;
  archivedAt: string;
  archived?: boolean;
}

export interface ChatRecordEdgeNotice {
  kind: "redacted" | "conflict" | "error";
  databasePath: string;
  recordTitle?: string;
  recordHref?: string;
  message: string;
  detail: string;
  expectedGeneration?: number;
  currentGeneration?: number;
}
