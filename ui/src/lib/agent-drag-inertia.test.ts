import { describe, expect, it } from "vitest";
import { BASE_POSE, type Sample } from "@paperclipai/shared/cliplab/model";
import {
  DragInertiaTracker,
  applyDragInertiaToSample,
  createNeutralDragInertiaSnapshot,
} from "./agent-drag-inertia";

function makeBaseSample(): Sample {
  return {
    pose: { ...BASE_POSE },
    blink: 0.5,
    bob: 0,
    breathe: 0,
    expressionId: "idle",
    beatIndex: 0,
    stepIndex: 0,
    faceLayers: [{ traits: { eye: "dot", mouth: "smile", faceSet: "set-1", brows: "none", cheeks: false, tongue: false, teeth: false, drool: false }, weight: 1 }],
  };
}

describe("DragInertiaTracker", () => {
  it("starts in a lifted curious mood at rest", () => {
    const tracker = new DragInertiaTracker();
    const initial = tracker.reset(100);
    expect(initial.mood).toBe("lifted");
    expect(initial.tiltDeg).toBe(0);
    expect(initial.scaleX).toBe(1);
    expect(initial.scaleY).toBe(1);

    const sample = applyDragInertiaToSample(makeBaseSample(), initial, 0.2);
    expect(sample.pose.eye).toBe("wide");
    expect(sample.pose.mouth).toBe("oh");
    expect(sample.pose.brows).toBe("raised");
    expect(sample.faceLayers).toBeUndefined();
    expect(sample.blink).toBe(0);
  });

  it("tilts opposite horizontal drag direction and transitions into gliding and wheee on fast drags", () => {
    const tracker = new DragInertiaTracker();
    tracker.reset(0);

    // Steady right-ward drag -> negative pendulum tilt (bottom swings left) and positive gazeX.
    let snap = tracker.pushDelta(0, 0, 16);
    for (let i = 1; i <= 12; i += 1) {
      snap = tracker.pushDelta(i * 18, 0, 16 + i * 16);
    }

    expect(snap.vx).toBeGreaterThan(500);
    expect(snap.tiltDeg).toBeLessThan(-5);
    expect(snap.gazeX).toBeGreaterThan(0.4);
    expect(snap.scaleX).toBeGreaterThan(1);
    expect(snap.mood).toBe("wheee");

    const wheeeSample = applyDragInertiaToSample(makeBaseSample(), snap, 0.5);
    expect(wheeeSample.pose.mouth).toBe("open");
    expect(wheeeSample.pose.tongue).toBe(true);
    expect(wheeeSample.pose.prop).toBe("sparkle");
    expect(wheeeSample.propAmount).toBe(1);
    expect(wheeeSample.pose.rotationZ).toBeLessThan(0);
  });

  it("enters dizzy mood with sweat prop and asymmetric eyes when shaken back and forth", () => {
    const tracker = new DragInertiaTracker();
    tracker.reset(0);

    let t = 0;
    let dx = 0;
    let snap = tracker.getSnapshot();
    const steps = [32, -32, 36, -36, 36, -36];
    for (const delta of steps) {
      t += 20;
      dx += delta;
      snap = tracker.pushDelta(dx, 0, t);
    }

    expect(snap.mood).toBe("dizzy");
    expect(snap.dizzy).toBeGreaterThanOrEqual(0.55);

    const dizzySample = applyDragInertiaToSample(makeBaseSample(), snap, 0.4);
    expect(dizzySample.pose.mouth).toBe("wave");
    expect(dizzySample.pose.prop).toBe("sweat");
    expect(dizzySample.pose.brows).toBe("worried");
    expect(dizzySample.pose.leftScale).not.toBe(dizzySample.pose.rightScale);
  });

  it("decays smoothly back to lifted neutral when dragging stops", () => {
    const tracker = new DragInertiaTracker();
    tracker.reset(0);
    for (let i = 1; i <= 8; i += 1) {
      tracker.pushDelta(i * 22, 0, i * 16);
    }
    expect(tracker.getSnapshot().mood).toBe("wheee");

    let t = 8 * 16;
    for (let i = 0; i < 90; i += 1) {
      t += 16;
      tracker.step(t);
    }
    const settled = tracker.getSnapshot();
    expect(settled.mood).toBe("lifted");
    expect(Math.abs(settled.tiltDeg)).toBeLessThan(1.5);
    expect(Math.abs(settled.vx)).toBeLessThan(5);
  });

  it("does not mutate the input sample", () => {
    const base = makeBaseSample();
    const before = structuredClone(base);
    applyDragInertiaToSample(base, createNeutralDragInertiaSnapshot(), 0.1);
    expect(base).toEqual(before);
  });
});
