import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";

export const HEARTBEAT_LOOP_GUARD_THRESHOLDS = [3, 5] as const;
export const HEARTBEAT_LOOP_GUARD_LOOKBACK = 8 as const;

const LOOP_GUARD_COUNTED_STATUSES = ["succeeded", "failed", "timed_out"] as const;
const LOOP_GUARD_BOUNDARY_STATUSES = ["cancelled", "interrupted"] as const;
const LOOP_GUARD_QUERY_STATUSES = [...LOOP_GUARD_COUNTED_STATUSES, ...LOOP_GUARD_BOUNDARY_STATUSES];

export interface LoopGuardRunOutcome {
  status: string;
  errorCode: string | null;
}

export interface LoopGuardDetection {
  repeatCount: number;
  status: string;
  errorCode: string | null;
}

const LOOP_GUARD_ERROR_CODE_RE = /^[A-Za-z0-9_.:/@+-]{1,64}$/;

function normalizeErrorCode(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function noticeErrorCode(value: string | null): string | null {
  return value !== null && LOOP_GUARD_ERROR_CODE_RE.test(value) ? value : null;
}

export function fingerprintHeartbeatRunForLoopGuard(run: LoopGuardRunOutcome): string {
  return JSON.stringify([run.status, normalizeErrorCode(run.errorCode)]);
}

function isCountedStatus(status: string): boolean {
  return (LOOP_GUARD_COUNTED_STATUSES as readonly string[]).includes(status);
}

function isBoundaryStatus(status: string): boolean {
  return (LOOP_GUARD_BOUNDARY_STATUSES as readonly string[]).includes(status);
}

export function detectRepeatHeartbeatLoop(
  newestFirst: ReadonlyArray<LoopGuardRunOutcome>,
  thresholds: ReadonlyArray<number> = HEARTBEAT_LOOP_GUARD_THRESHOLDS,
): LoopGuardDetection | null {
  let fingerprint: string | null = null;
  let repeatCount = 0;
  let status = "";
  let errorCode: string | null = null;
  for (const run of newestFirst) {
    if (!isCountedStatus(run.status)) {
      if (isBoundaryStatus(run.status)) break;
      continue;
    }
    const current = fingerprintHeartbeatRunForLoopGuard(run);
    if (fingerprint === null) {
      fingerprint = current;
      status = run.status;
      errorCode = normalizeErrorCode(run.errorCode);
      repeatCount = 1;
      continue;
    }
    if (current !== fingerprint) break;
    repeatCount += 1;
  }
  if (repeatCount < 2 || !thresholds.includes(repeatCount)) return null;
  return { repeatCount, status, errorCode };
}

const LOOP_GUARD_GENTLE_NOTICE =
  "Loop guard: the last runs on this issue ended the same way. "
  + "Analyze the last result before you act. If the same approach already "
  + "failed, change the approach or stop and report.";

function describeLoopGuardOutcome(detection: LoopGuardDetection): string {
  const errorCode = noticeErrorCode(detection.errorCode);
  const error = errorCode ? ` (error ${errorCode})` : "";
  return `${detection.repeatCount} consecutive runs ended with status "${detection.status}"${error}`;
}

export function buildLoopGuardNotice(detection: LoopGuardDetection): string {
  if (detection.repeatCount === HEARTBEAT_LOOP_GUARD_THRESHOLDS[0]) {
    return `${LOOP_GUARD_GENTLE_NOTICE} (${describeLoopGuardOutcome(detection)}.)`;
  }
  return (
    "Loop guard: repeated runs are not making progress. "
    + `${describeLoopGuardOutcome(detection)}. `
    + "Do not repeat the same actions again. Inspect the latest result and "
    + "choose a different action, or finish the task if you gathered enough "
    + "evidence. If the issue cannot advance, report the blocker and stop."
  );
}

export async function loadLoopGuardNotice(input: {
  db: Db;
  companyId: string;
  issueId: string;
  agentId: string;
  excludeRunId: string;
}): Promise<string | null> {
  const rows = await input.db
    .select({
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.agentId, input.agentId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
        ne(heartbeatRuns.id, input.excludeRunId),
        inArray(heartbeatRuns.status, [...LOOP_GUARD_QUERY_STATUSES]),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(HEARTBEAT_LOOP_GUARD_LOOKBACK);
  const detection = detectRepeatHeartbeatLoop(rows);
  return detection ? buildLoopGuardNotice(detection) : null;
}
