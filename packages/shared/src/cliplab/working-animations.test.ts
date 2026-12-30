import { describe, expect, it } from "vitest";
import { appearanceForPalette } from "../agent-appearance.js";
import { characterDefinition, workingInitialTime } from "./definition.js";
import { animationDuration, expressionDuration, sampleDefinition } from "./model.js";
import { characterRotation, RIGHT_FACING_CHARACTER_ROTATION } from "./renderer.js";
import {
  WORKING_ANIMATION_CLIPS,
  WORKING_CLIP_ANIMATIONS,
  WORKING_EXPRESSIONS,
  buildWorkingAnimationForSeed,
  workingPhaseOffset,
} from "./working-animations.js";

describe("working-animations", () => {
  it("defines a varied, calm library of 12 distinct working clips across thinking, focus, payoff, and pause categories", () => {
    expect(WORKING_ANIMATION_CLIPS.length).toBeGreaterThanOrEqual(8);
    expect(WORKING_ANIMATION_CLIPS.length).toBe(12);

    const ids = new Set(WORKING_ANIMATION_CLIPS.map((clip) => clip.id));
    expect(ids.size).toBe(WORKING_ANIMATION_CLIPS.length);

    const categories = new Set(WORKING_ANIMATION_CLIPS.map((clip) => clip.category));
    expect(categories).toEqual(new Set(["thinking", "focus", "payoff", "pause"]));

    for (const clip of WORKING_ANIMATION_CLIPS) {
      expect(clip.expression.id).toBe(clip.id);
      expect(clip.expression.beats.length).toBeGreaterThanOrEqual(3);
      expect(expressionDuration(clip.expression)).toBeGreaterThanOrEqual(4.5);

      for (const beat of clip.expression.beats) {
        expect(beat.duration).toBeGreaterThanOrEqual(1.0);
        expect(Math.abs(beat.pose.rotationX)).toBeLessThanOrEqual(10);
        expect(Math.abs(beat.pose.rotationY)).toBeLessThanOrEqual(10);
        expect(Math.abs(beat.pose.rotationZ)).toBeLessThanOrEqual(10);
        expect(beat.pose.squash).toBeGreaterThanOrEqual(0.95);
        expect(beat.pose.squash).toBeLessThanOrEqual(1.05);
      }
    }
  });

  it("builds deterministic, staggered per-agent working sequences that mix focus, pauses, and occasional payoffs", () => {
    const seqA1 = buildWorkingAnimationForSeed("agent-mayer");
    const seqA2 = buildWorkingAnimationForSeed("agent-mayer");
    const seqB = buildWorkingAnimationForSeed("agent-codie");

    expect(seqA1).toEqual(seqA2);
    expect(seqA1.loop).toBe(true);
    expect(seqA1.id).toBe("working");
    expect(seqA1.steps.map((s) => s.expressionId)).not.toEqual(seqB.steps.map((s) => s.expressionId));

    const byId = new Map(WORKING_ANIMATION_CLIPS.map((clip) => [clip.id, clip]));
    const counts = { thinking: 0, focus: 0, payoff: 0, pause: 0 };
    for (const step of seqA1.steps) {
      const clip = byId.get(step.expressionId);
      expect(clip).toBeDefined();
      counts[clip!.category] += 1;
    }

    expect(counts.thinking + counts.focus).toBeGreaterThan(counts.payoff + counts.pause);
    expect(counts.payoff).toBeGreaterThanOrEqual(2);
    expect(counts.pause).toBeGreaterThanOrEqual(2);

    const phaseA = workingPhaseOffset("agent-mayer", seqA1);
    const phaseB = workingPhaseOffset("agent-codie", seqB);
    expect(phaseA).toBeGreaterThanOrEqual(0);
    expect(phaseA).toBeLessThan(animationDuration(seqA1));
    expect(phaseA).not.toBe(phaseB);
  });

  it("registers all working clips in characterDefinition and applies seeded sequences when workingSeed is provided", () => {
    const appearance = appearanceForPalette("arctic-blue");
    const unseeded = characterDefinition(appearance, false);
    const seeded = characterDefinition(appearance, false, { workingSeed: "agent-mayer" });

    for (const expr of WORKING_EXPRESSIONS) {
      expect(unseeded.expressions.some((e) => e.id === expr.id)).toBe(true);
      expect(seeded.expressions.some((e) => e.id === expr.id)).toBe(true);
    }
    for (const anim of WORKING_CLIP_ANIMATIONS) {
      expect(seeded.animations.some((a) => a.id === anim.id)).toBe(true);
    }

    const seededWorking = seeded.animations.find((a) => a.id === "working");
    expect(seededWorking?.steps.length).toBeGreaterThanOrEqual(12);

    const initial = workingInitialTime("agent-mayer");
    expect(initial).toBeGreaterThanOrEqual(0);
    expect(initial).toBeLessThan(animationDuration(seededWorking!));

    const sample = sampleDefinition(seeded, "working", initial);
    expect(sample.expressionId.startsWith("working-")).toBe(true);
  });

  it("faces right across every working clip beat when rendered with RIGHT_FACING_CHARACTER_ROTATION", () => {
    expect(RIGHT_FACING_CHARACTER_ROTATION.y).toBeGreaterThan(0);
    for (const clip of WORKING_ANIMATION_CLIPS) {
      for (const beat of clip.expression.beats) {
        const resolved = characterRotation(
          { trueFront: false, followRotation: false },
          beat.pose,
          RIGHT_FACING_CHARACTER_ROTATION,
        );
        expect(resolved.y, `${clip.id}/${beat.id} should face right`).toBeGreaterThan(0);
      }
    }
  });
});
