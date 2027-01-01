import assert from "node:assert/strict";
import test from "node:test";
import { qualificationReport, qualificationCadence } from "./muse-qualification-report.mjs";
const HOUR = 3_600_000, start = Date.UTC(2099, 0, 1), expiry = start + 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
function evidence() {
  const samples = Array.from({ length: 24 }, (_, slot) => slot).filter(slot => slot < 6 || slot >= 9).map(slot => {
    const queued = start + slot * HOUR;
    return { slot, issueId: "issue-" + slot, runId: "run-" + slot, assignmentId: "assignment-" + slot,
      queuedAt: iso(queued), offeredAt: iso(queued + 100), claimedAt: iso(queued + 2000),
      nativeAcceptedAt: iso(queued + 2100), acceptedResultAt: iso(queued + 9000), finalizedAt: iso(queued + 10000),
      nativeSucceeded: true, documentMarkerVerified: true, unattended: true, attempts: 1, documentSha256: "b".repeat(64) };
  });
  return { qualification: { startedAt: iso(start), expiresAt: iso(expiry), deadlineEnforcedAt: iso(expiry + 1000), requestedPollIntervalMs: 5000 },
    provenance: { coreRevision: "a".repeat(40), runnerRevision: "b".repeat(40), protocolVersion: 1, mode: "live", profile: "muse-personal", environment: "local" },
    assignments: samples.map(({ issueId, runId, assignmentId, offeredAt, claimedAt, nativeAcceptedAt, acceptedResultAt, finalizedAt }) => ({
      id: assignmentId, issueId, runId, status: "settled", interventionObserved: false,
      offeredAt, claimedAt, nativeAcceptedAt, acceptedResultAt, finalizedAt,
    })),
    samples, cadence: { from: iso(start), to: iso(expiry), observedIntervals: 17279, withinSevenSeconds: 17000, missingIntervals: 0, maxUnobservedGapMs: 0, complete: true },
    idleWindows: [{ from: iso(start + 6 * HOUR), to: iso(start + 9 * HOUR), coverageComplete: true, healthy: true, activeAssignments: 0, unconsumedInputs: 0 }],
    cleanup: { authorityRevoked: true, detectorRemovalRequested: true, detectorRemoved: true, detectorEvidenceSource: "authenticated_worker_report", detectorEvidenceRecordedAt: iso(expiry + 1000), detectorObservationAt: iso(expiry + 1000), workerStopUnconfirmed: false, nativeEffectsUnknown: false }, interventions: [],
    workflows: Object.fromEntries(["researchDocument", "clarification", "followUp", "freshConversationProactive"].map(key => [key, { verified: true }])) };
}
test("complete live evidence reports claim and full-response latency separately", () => {
  const result = qualificationReport(evidence(), expiry + 2000);
  assert.equal(result.qualificationPassed, true); assert.equal(result.releaseQualified, true);
  assert.equal(result.successfulNativeTasks, 21); assert.equal(result.queueToClaim.p95Ms, 2000);
  assert.equal(result.fullResponse.p95Ms, 10000); assert.equal(result.cost, null);
  assert.equal(result.queueToOffer.p95Ms, 100);
  assert.equal(result.offerToClaim.p95Ms, 1900);
  assert.equal(result.claimToNativeAccept.p95Ms, 100);
  assert.equal(result.nativeAcceptToResult.p95Ms, 6900);
  assert.equal(result.resultToFinalization.p95Ms, 1000);
});
test("all retained receipts must match one unassisted server assignment each", () => {
  const e = evidence();
  e.assignments.reverse();
  e.assignments.pop();
  e.samples.shift();
  assert.equal(qualificationReport(e, expiry + 2000).qualificationPassed, true);
  for (const change of [
    x => x.assignments.pop(), x => x.samples.pop(), x => delete x.assignments,
    x => x.assignments[0].runId = x.assignments[1].runId,
    x => x.assignments[0].finalizedAt = x.assignments[1].finalizedAt,
    x => x.assignments[0].status = "fenced", x => x.assignments[0].interventionObserved = true,
    x => delete x.assignments[0].interventionObserved,
    x => delete x.samples[0].documentMarkerVerified,
    x => x.samples[0].documentMarkerVerified = false,
  ]) {
    const x = evidence();
    change(x);
    const result = qualificationReport(x, expiry + 2000);
    assert.equal(result.qualificationPassed, false, String(change));
    assert.equal(result.releaseQualified, false);
  }
});
test("incomplete timing stays unknown and a truncated document digest cannot qualify", () => {
  const e = evidence();
  e.samples[0].documentSha256 = "d".repeat(40);
  const report = qualificationReport(e, expiry + 2000);
  assert.equal(report.qualificationPassed, false);
  assert.equal(report.samples[0].documentSha256, null);
  delete e.samples[1].claimedAt;
  const partial = qualificationReport(e, expiry + 2000);
  assert.equal(partial.offerToClaim.count, 20);
  assert.equal(partial.claimToNativeAccept.count, 20);
  assert.equal(partial.queueToOffer.count, 21);
});
test("a sample in the reserved idle period cannot count even with two hours of later idle", () => {
  const e = evidence();
  const sample = e.samples.find(sample => sample.slot === 5);
  sample.slot = 6;
  for (const key of ["queuedAt", "offeredAt", "claimedAt", "nativeAcceptedAt", "acceptedResultAt", "finalizedAt"]) {
    sample[key] = iso(Date.parse(sample[key]) + HOUR);
  }
  e.idleWindows[0].from = iso(start + 7 * HOUR);
  const report = qualificationReport(e, expiry + 2000);
  assert.equal(report.qualificationPassed, false);
  assert.ok(report.reasons.includes("sample_slot_time_mismatch"));
});
test("only continuous idle time inside hours six through nine counts", () => {
  const e = evidence();
  const [window] = e.idleWindows;
  window.from = iso(start + 6 * HOUR - 60_000);
  window.to = iso(start + 8 * HOUR - 1);
  let report = qualificationReport(e, expiry + 2000);
  assert.equal(report.qualificationPassed, false);
  assert.ok(report.reasons.includes("sustained_idle_not_verified"));

  e.idleWindows.push({ ...window, from: iso(start + 8 * HOUR), to: iso(start + 9 * HOUR) });
  assert.equal(qualificationReport(e, expiry + 2000).sustainedIdleVerified, false);

  e.idleWindows = [{ ...window, to: iso(start + 8 * HOUR) }];
  report = qualificationReport(e, expiry + 2000);
  assert.equal(report.sustainedIdleVerified, true);
  assert.equal(report.qualificationPassed, true);
});
test("qualification requires an unattended success in hour nine", () => {
  const e = evidence();
  const slotNine = e.samples.find(sample => sample.slot === 9);
  e.samples = e.samples.filter(sample => sample !== slotNine);
  e.assignments = e.assignments.filter(assignment => assignment.id !== slotNine.assignmentId);
  let report = qualificationReport(e, expiry + 2000);
  assert.equal(report.successfulNativeTasks, 20);
  assert.equal(report.qualificationPassed, false);
  assert.ok(report.reasons.includes("post_idle_sample_not_verified"));

  const assisted = evidence();
  assisted.samples.find(sample => sample.slot === 9).unattended = false;
  report = qualificationReport(assisted, expiry + 2000);
  assert.equal(report.qualificationPassed, false);
  assert.ok(report.reasons.includes("post_idle_sample_not_verified"));
});
test("synthetic evidence and old sixty-second cadence cannot qualify", () => {
  for (const change of [e => e.provenance.mode = "synthetic", e => e.qualification.requestedPollIntervalMs = 60000,
    e => { e.cadence.observedIntervals = 1440; e.cadence.withinSevenSeconds = 0; }]) {
    const e = evidence(); change(e); assert.equal(qualificationReport(e, expiry + 2000).qualificationPassed, false);
  }
});
test("distinct slot labels cannot reuse one hour of native receipts", () => {
  const e = evidence();
  for (const sample of e.samples) sample.queuedAt = iso(start + 1000);
  const report = qualificationReport(e, expiry + 2000);
  assert.equal(report.qualificationPassed, false);
  assert.ok(report.reasons.includes("sample_slot_time_mismatch"));
});
test("missing cadence tails, idle gaps, claims, native completion and cleanup each fail closed", () => {
  const changes = [e => e.cadence.complete = false, e => e.cadence.missingIntervals = 1,
    e => e.cadence.to = iso(expiry - HOUR), e => e.cadence.maxUnobservedGapMs = 61000,
    e => e.idleWindows[0].coverageComplete = false, e => e.idleWindows[0].activeAssignments = 1,
    e => delete e.samples[0].claimedAt, e => e.samples[0].nativeSucceeded = false,
    e => e.samples[0].unattended = false, e => e.samples[0].attempts = 2,
    e => e.samples[0].slot = e.samples[1].slot, e => e.samples[0].acceptedResultAt = iso(expiry + 1),
    e => e.samples[0].finalizedAt = iso(start + 7 * HOUR), e => e.cleanup.workerStopUnconfirmed = true,
    e => e.cleanup.nativeEffectsUnknown = true, e => e.qualification.deadlineEnforcedAt = iso(expiry + HOUR),
    e => e.interventions.push({ kind: "manual_chat" }), e => e.provenance.runnerRevision = "unknown"];
  for (const change of changes) { const e = evidence(); change(e); assert.equal(qualificationReport(e, expiry + 2000).qualificationPassed, false, String(change)); }
  assert.equal(qualificationReport(evidence(), start + HOUR).qualificationPassed, false);
});
test("successful soak alone does not imply product journey qualification", () => {
  const e = evidence(); e.workflows.clarification.verified = false;
  const result = qualificationReport(e, expiry + 2000);
  assert.equal(result.qualificationPassed, true); assert.equal(result.releaseQualified, false);
});
test("public projection does not copy credentials, private text or identity fields", () => {
  const e = evidence(); e.accessToken = "private-secret"; e.samples[0].issueId = "private-task";
  e.provenance.privateConversation = "private-conversation";
  const output = JSON.stringify(qualificationReport(e, expiry + 2000));
  for (const secret of ["private-secret", "private-task", "private-conversation"]) assert.equal(output.includes(secret), false);
});

test("cadence merges replica timestamps and exposes missing persisted contacts", () => {
  const input = { startedAt: iso(start), expiresAt: iso(start + 20000), cadenceEvidenceComplete: true,
    contacts: [
      { contacts: 3, timestamps: [iso(start), iso(start + 10000), iso(start + 20000)], incomplete: false },
      { contacts: 2, timestamps: [iso(start + 5000), iso(start + 15000)], incomplete: false },
    ] };
  assert.deepEqual(qualificationCadence(input), { from: iso(start), to: iso(start + 20000), observedIntervals: 4,
    withinSevenSeconds: 4, missingIntervals: 0, maxUnobservedGapMs: 5000, complete: true });
  input.contacts[1].contacts = 3;
  assert.equal(qualificationCadence(input).complete, false);
  assert.equal(qualificationCadence(input).missingIntervals, 1);
  input.contacts[1].contacts = 2; input.cadenceEvidenceComplete = false;
  assert.equal(qualificationCadence(input).complete, false);
});


test("a receiver outage fails qualification despite otherwise regular five-second polling", () => {
  const e = evidence();
  const outageStart = start + 12 * HOUR;
  const timestamps = Array.from({ length: 24 * HOUR / 5000 + 1 }, (_, index) => start + index * 5000)
    .filter(at => at <= outageStart || at >= outageStart + 10 * 60_000).map(iso);
  e.cadence = qualificationCadence({ startedAt: iso(start), expiresAt: iso(expiry), cadenceEvidenceComplete: true,
    contacts: [{ contacts: timestamps.length, timestamps, incomplete: false }] });
  assert.equal(e.cadence.maxUnobservedGapMs, 10 * 60_000);
  assert.ok(e.cadence.withinSevenSeconds / e.cadence.observedIntervals > 0.99);
  assert.ok(e.cadence.observedIntervals >= Math.floor(24 * HOUR / 7000));
  const report = qualificationReport(e, expiry + 2000);
  assert.equal(report.qualificationPassed, false);
  assert.equal(report.releaseQualified, false);
  assert.ok(report.reasons.includes("incomplete_receiver_cadence_evidence"));
});

test("deadline cleanup remains incomplete until detector removal is requested and reported", () => {
  for (const flags of [{}, { detectorRemovalRequested: false, detectorRemoved: false },
    { detectorRemovalRequested: true, detectorRemoved: false },
    { detectorRemovalRequested: false, detectorRemoved: true },
    { detectorRemovalRequested: "true", detectorRemoved: true },
    { detectorRemovalRequested: true, detectorRemoved: 1 }]) {
    const e = evidence();
    delete e.cleanup.detectorRemovalRequested; delete e.cleanup.detectorRemoved;
    Object.assign(e.cleanup, flags);
    const report = qualificationReport(e, expiry + 2000);
    assert.equal(report.qualificationPassed, false);
    assert.equal(report.releaseQualified, false); assert.equal(report.deadlineCleanupVerified, false);
    assert.equal(report.authorityRevoked, true);
    assert.equal(report.detectorRemovalRequested, flags.detectorRemovalRequested === true);
    assert.equal(report.detectorRemovalReported, flags.detectorRemoved === true);
    assert.ok(report.reasons.includes("deadline_cleanup_not_verified"));
  }
  const complete = qualificationReport(evidence(), expiry + 2000);
  assert.equal(complete.schema, "paperclip.muse-qualification.v5");
  assert.equal(complete.qualificationPassed, true); assert.equal(complete.releaseQualified, true);
  assert.equal(complete.deadlineCleanupVerified, true);
  assert.equal(complete.detectorRemovalRequested, true); assert.equal(complete.detectorRemovalReported, true);
  assert.match(complete.evidenceBoundary, /worker-reported, not independently confirmed by the provider/);
});


test("deadline cleanup requires trusted timely provenance and distinguishes operator observation", () => {
  for (const source of [undefined, "disabled", "public_activity", "operator_summary"]) {
    const e = evidence(); e.cleanup.detectorEvidenceSource = source;
    assert.equal(qualificationReport(e, expiry + 2000).qualificationPassed, false);
  }
  for (const field of ["detectorEvidenceRecordedAt", "detectorObservationAt"]) {
    const e = evidence(); e.cleanup[field] = iso(expiry - 1);
    assert.equal(qualificationReport(e, expiry + 2000).deadlineCleanupVerified, false);
  }
  const e = evidence(); e.cleanup.detectorEvidenceSource = "operator_runtime_attestation";
  const report = qualificationReport(e, expiry + 2000);
  assert.equal(report.qualificationPassed, true); assert.equal(report.detectorEvidenceSource, "operator_runtime_attestation");
  assert.match(report.evidenceBoundary, /operator-attested from supported-runtime observation/);
  assert.doesNotMatch(report.evidenceBoundary, /removal is authenticated worker-reported/);
  e.cleanup.nativeEffectsUnknown = true;
  assert.equal(qualificationReport(e, expiry + 2000).qualificationPassed, false);
});
