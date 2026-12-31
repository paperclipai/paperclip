import { describe, expect, it } from "vitest";
import {
  applyDocumentDelta,
  encodeDocumentDelta,
} from "../services/document-revision-delta.js";

describe("document revision forward delta encoding", () => {
  it("round-trips localized edits with compact splice deltas", () => {
    const base =
      "# Project Spec\n\n" +
      "This is a long specification paragraph with lots of stable content that does not change between edits.\n".repeat(
        20,
      );
    const edited = base.replace("Project Spec", "Project Spec v2");

    const delta = encodeDocumentDelta(base, edited);
    expect(applyDocumentDelta(base, delta)).toBe(edited);
    expect(delta.length).toBeLessThan(base.length * 0.1);
  });

  it("round-trips multi-hunk line edits across a large document", () => {
    const lines = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: stable content for section ${i % 10}`);
    const base = lines.join("\n");

    const nextLines = [...lines];
    nextLines[2] = "Line 3: updated header note";
    nextLines.splice(50, 2, "Inserted A", "Inserted B", "Inserted C");
    nextLines[nextLines.length - 2] = "Final summary updated";
    const edited = nextLines.join("\n");

    const delta = encodeDocumentDelta(base, edited);
    expect(applyDocumentDelta(base, delta)).toBe(edited);
    expect(delta.length).toBeLessThan(base.length * 0.25);
  });

  it("round-trips unicode, emoji, and empty edge cases", () => {
    const cases: Array<[string, string]> = [
      ["", "Hello 🚀"],
      ["Hello 🚀", ""],
      ["Alpha\nBeta\nGamma", "Alpha\nβeta 🎉\nGamma\nDelta"],
      ["identical", "identical"],
    ];
    for (const [prev, next] of cases) {
      const delta = encodeDocumentDelta(prev, next);
      expect(applyDocumentDelta(prev, delta)).toBe(next);
    }
  });

  it("reconstructs a 10-step sequential delta chain accurately with large storage savings", () => {
    let body = "# Runbook\n\n" + "Step details and checklist items.\n".repeat(100);
    const snapshotBytes = body.length;
    const snapshots: string[] = [body];
    const deltas: string[] = [];

    for (let rev = 2; rev <= 10; rev += 1) {
      const nextBody = `${body}\n- Revision ${rev} log note`;
      const delta = encodeDocumentDelta(body, nextBody);
      deltas.push(delta);
      body = nextBody;
      snapshots.push(body);
    }

    let reconstructed = snapshots[0]!;
    for (let i = 0; i < deltas.length; i += 1) {
      reconstructed = applyDocumentDelta(reconstructed, deltas[i]!);
      expect(reconstructed).toBe(snapshots[i + 1]);
    }

    const totalDeltaBytes = deltas.reduce((sum, d) => sum + d.length, 0);
    const naiveFullBytes = snapshots.slice(1).reduce((sum, s) => sum + s.length, 0);
    expect(totalDeltaBytes).toBeLessThan(naiveFullBytes * 0.05);
    expect(snapshotBytes + totalDeltaBytes).toBeLessThan(naiveFullBytes * 0.2);
  });
});
