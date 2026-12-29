import type { Sample } from "@paperclipai/shared/cliplab/model";

export type DragInertiaMood = "lifted" | "gliding" | "wheee" | "dizzy";

export interface DragInertiaSnapshot {
  /** Smoothed horizontal velocity in px/s. */
  vx: number;
  /** Smoothed vertical velocity in px/s. */
  vy: number;
  /** Smoothed horizontal acceleration in px/s^2. */
  ax: number;
  /** Smoothed vertical acceleration in px/s^2. */
  ay: number;
  /** Spring-damped pendulum dangle angle in degrees (-28..28). */
  tiltDeg: number;
  /** 3D horizontal yaw turn in degrees (-26..26). */
  yawDeg: number;
  /** 3D vertical pitch in degrees (-18..18). */
  pitchDeg: number;
  /** Horizontal squash/stretch multiplier (~0.88..1.14). */
  scaleX: number;
  /** Vertical squash/stretch multiplier (~0.88..1.14). */
  scaleY: number;
  /** Eye gaze X (-1..1), reacting to travel direction and whip. */
  gazeX: number;
  /** Eye gaze Y (-1..1), reacting to travel direction and whip. */
  gazeY: number;
  /** Subtle vertical lag of facial features from vertical g-force. */
  faceOffsetY: number;
  /** Normalized drag speed intensity (0..1). */
  intensity: number;
  /** Normalized high-g excitement/whip impulse (0..1). */
  whip: number;
  /** Normalized rapid-reversal/shake score (0..1). */
  dizzy: number;
  /** Current playful expression mood. */
  mood: DragInertiaMood;
}

const MAX_TILT_DEG = 28;
const MAX_YAW_DEG = 26;
const MAX_PITCH_DEG = 18;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, value));
}

export function createNeutralDragInertiaSnapshot(): DragInertiaSnapshot {
  return {
    vx: 0,
    vy: 0,
    ax: 0,
    ay: 0,
    tiltDeg: 0,
    yawDeg: 0,
    pitchDeg: 0,
    scaleX: 1,
    scaleY: 1,
    gazeX: 0,
    gazeY: 0,
    faceOffsetY: 0,
    intensity: 0,
    whip: 0,
    dizzy: 0,
    mood: "lifted",
  };
}

/**
 * Spring-damped drag inertia physics for a picked-up agent tile.
 * Tracks pointer velocity, acceleration, pendulum dangle, squash/stretch,
 * and playful expression moods ("lifted", "gliding", "wheee", "dizzy").
 */
export class DragInertiaTracker {
  private lastDeltaX = 0;
  private lastDeltaY = 0;
  private lastSampleMs: number | null = null;
  private lastStepMs: number | null = null;

  private vx = 0;
  private vy = 0;
  private ax = 0;
  private ay = 0;
  private prevSignX = 0;
  private prevSignY = 0;

  // Pendulum spring state (angle in deg, angular velocity in deg/s).
  private tiltDeg = 0;
  private tiltVel = 0;

  private yawDeg = 0;
  private pitchDeg = 0;
  private gazeX = 0;
  private gazeY = 0;
  private faceOffsetY = 0;
  private whip = 0;
  private dizzy = 0;
  private snapshot: DragInertiaSnapshot = createNeutralDragInertiaSnapshot();

  reset(nowMs?: number): DragInertiaSnapshot {
    this.lastDeltaX = 0;
    this.lastDeltaY = 0;
    this.lastSampleMs = nowMs ?? null;
    this.lastStepMs = nowMs ?? null;
    this.vx = 0;
    this.vy = 0;
    this.ax = 0;
    this.ay = 0;
    this.prevSignX = 0;
    this.prevSignY = 0;
    this.tiltDeg = 0;
    this.tiltVel = 0;
    this.yawDeg = 0;
    this.pitchDeg = 0;
    this.gazeX = 0;
    this.gazeY = 0;
    this.faceOffsetY = 0;
    this.whip = 0;
    this.dizzy = 0;
    this.snapshot = createNeutralDragInertiaSnapshot();
    return this.snapshot;
  }

  /** Feed cumulative drag translation `(dx, dy)` (e.g. from dnd-kit `event.delta`). */
  pushDelta(dx: number, dy: number, nowMs: number): DragInertiaSnapshot {
    if (this.lastSampleMs === null) {
      this.lastDeltaX = dx;
      this.lastDeltaY = dy;
      this.lastSampleMs = nowMs;
      this.lastStepMs = nowMs;
      return this.snapshot;
    }

    const dt = clamp((nowMs - this.lastSampleMs) / 1000, 0.008, 0.1);
    const stepX = dx - this.lastDeltaX;
    const stepY = dy - this.lastDeltaY;
    this.lastDeltaX = dx;
    this.lastDeltaY = dy;
    this.lastSampleMs = nowMs;

    const instVx = clamp(stepX / dt, -2600, 2600);
    const instVy = clamp(stepY / dt, -2600, 2600);

    const instAx = clamp((instVx - this.vx) / dt, -14000, 14000);
    const instAy = clamp((instVy - this.vy) / dt, -14000, 14000);

    // Smooth velocity & acceleration so jitter doesn't flicker expressions.
    const velBlend = 1 - Math.exp(-dt * 22);
    const accBlend = 1 - Math.exp(-dt * 16);
    this.vx += (instVx - this.vx) * velBlend;
    this.vy += (instVy - this.vy) * velBlend;
    this.ax += (instAx - this.ax) * accBlend;
    this.ay += (instAy - this.ay) * accBlend;

    // Detect sharp direction reversals ("shake / dizzy!").
    const signX = Math.abs(instVx) > 260 ? Math.sign(instVx) : 0;
    const signY = Math.abs(instVy) > 260 ? Math.sign(instVy) : 0;
    if ((signX !== 0 && this.prevSignX !== 0 && signX !== this.prevSignX)
      || (signY !== 0 && this.prevSignY !== 0 && signY !== this.prevSignY)) {
      this.dizzy = clamp(this.dizzy + 0.42, 0, 1);
      // Kick pendulum velocity on reversal for extra snappy dangle.
      this.tiltVel += clamp(-instVx * 0.09, -220, 220);
    }
    if (signX !== 0) this.prevSignX = signX;
    if (signY !== 0) this.prevSignY = signY;

    const speed = Math.hypot(this.vx, this.vy);
    const accel = Math.hypot(this.ax, this.ay);
    if (speed > 450 || accel > 2800) {
      const boost = clamp((speed - 380) / 900 + (accel - 2400) / 8000, 0, 1);
      this.whip = Math.max(this.whip, boost);
    }

    return this.step(nowMs);
  }

  /** Advance spring-damped inertia physics to `nowMs`. Safe to call on every animation frame. */
  step(nowMs: number): DragInertiaSnapshot {
    if (this.lastStepMs === null) {
      this.lastStepMs = nowMs;
      return this.snapshot;
    }

    const dt = clamp((nowMs - this.lastStepMs) / 1000, 0, 0.05);
    this.lastStepMs = nowMs;

    // If pointer hasn't moved recently, bleed velocity & acceleration down smoothly.
    const idleForMs = this.lastSampleMs === null ? 0 : nowMs - this.lastSampleMs;
    if (idleForMs > 28 && dt > 0) {
      const decay = Math.exp(-dt * 14);
      this.vx *= decay;
      this.vy *= decay;
      this.ax *= decay;
      this.ay *= decay;
      if (Math.hypot(this.vx, this.vy) < 4) {
        this.vx = 0;
        this.vy = 0;
      }
    }

    // Target pendulum angle: dragging right swings the bottom left (negative rotationZ).
    const targetTilt = clamp(-this.vx * 0.032 - this.ax * 0.0022, -MAX_TILT_DEG, MAX_TILT_DEG);
    // Spring-damper integration (underdamped for a playful dangle bounce!).
    const stiffness = 170;
    const damping = 13.5;
    const springAcc = (targetTilt - this.tiltDeg) * stiffness - this.tiltVel * damping;
    this.tiltVel += springAcc * dt;
    this.tiltDeg = clamp(this.tiltDeg + this.tiltVel * dt, -MAX_TILT_DEG * 1.15, MAX_TILT_DEG * 1.15);

    const smooth = 1 - Math.exp(-dt * 14);
    const targetYaw = clamp(this.vx * 0.028, -MAX_YAW_DEG, MAX_YAW_DEG);
    const targetPitch = clamp(this.vy * 0.022, -MAX_PITCH_DEG, MAX_PITCH_DEG);
    this.yawDeg += (targetYaw - this.yawDeg) * smooth;
    this.pitchDeg += (targetPitch - this.pitchDeg) * smooth;

    const targetGazeX = clamp(this.vx / 520, -1, 1);
    const targetGazeY = clamp(-this.vy / 520, -1, 1);
    this.gazeX += (targetGazeX - this.gazeX) * (1 - Math.exp(-dt * 18));
    this.gazeY += (targetGazeY - this.gazeY) * (1 - Math.exp(-dt * 18));

    // Facial features lag slightly behind vertical motion.
    const targetFaceOffsetY = clamp(this.vy / 9500, -0.045, 0.045);
    this.faceOffsetY += (targetFaceOffsetY - this.faceOffsetY) * smooth;

    // Decay whip & dizzy smoothly so playful reactions stay legible.
    this.whip = Math.max(0, this.whip * Math.exp(-dt * 3.2) - dt * 0.08);
    this.dizzy = Math.max(0, this.dizzy * Math.exp(-dt * 2.1) - dt * 0.05);

    const speed = Math.hypot(this.vx, this.vy);
    const intensity = clamp(speed / 850, 0, 1);

    // Volume-preserving squash & stretch along dominant travel axis.
    const horizStretch = clamp(Math.abs(this.vx) / 3800, 0, 0.12);
    const vertStretch = clamp(Math.abs(this.vy) / 3800, 0, 0.12);
    const scaleX = clamp(1 + horizStretch - vertStretch * 0.7, 0.88, 1.14);
    const scaleY = clamp(1 + vertStretch - horizStretch * 0.7, 0.88, 1.14);

    let mood: DragInertiaMood = "lifted";
    if (this.dizzy >= 0.55) {
      mood = "dizzy";
    } else if (intensity >= 0.62 || this.whip >= 0.58) {
      mood = "wheee";
    } else if (intensity >= 0.22) {
      mood = "gliding";
    }

    this.snapshot = {
      vx: this.vx,
      vy: this.vy,
      ax: this.ax,
      ay: this.ay,
      tiltDeg: clamp(this.tiltDeg, -MAX_TILT_DEG, MAX_TILT_DEG),
      yawDeg: this.yawDeg,
      pitchDeg: this.pitchDeg,
      scaleX,
      scaleY,
      gazeX: this.gazeX,
      gazeY: this.gazeY,
      faceOffsetY: this.faceOffsetY,
      intensity,
      whip: this.whip,
      dizzy: this.dizzy,
      mood,
    };
    return this.snapshot;
  }

  getSnapshot(): DragInertiaSnapshot {
    return this.snapshot;
  }
}

/**
 * Applies drag inertia physics to a live ClipLab character sample so the
 * agent's eyes, brows, mouth, head tilt, squash/stretch, and props react
 * playfully and unmistakably to being dragged around the grid.
 */
export function applyDragInertiaToSample(
  sample: Sample,
  inertia: DragInertiaSnapshot,
  elapsed: number,
): Sample {
  const basePose = sample.pose;
  const speedBias = clamp(inertia.vx / 900, -1, 1);
  // 3D character rotation (note: renderer applies rotationX/Y/Z directly when followRotation=false).
  const rotationZ = clamp(inertia.tiltDeg * 0.65, -22, 22);
  const rotationY = clamp(inertia.yawDeg, -26, 26);
  const rotationX = clamp(inertia.pitchDeg, -18, 18);
  // ClipLab squash > 1 stretches vertically, < 1 squashes vertically.
  const squash = clamp(1 + (inertia.scaleY - inertia.scaleX) * 0.75, 0.88, 1.14);

  if (inertia.mood === "dizzy") {
    const wobble = Math.sin(elapsed * 22) * 0.22;
    return {
      ...sample,
      blink: 0,
      faceLayers: undefined,
      effectPhase: elapsed,
      propAmount: 1,
      pose: {
        ...basePose,
        eye: "wide",
        mouth: "wave",
        brows: "worried",
        prop: "sweat",
        propSize: 1.15,
        propCount: 2,
        eyeSize: 1.2,
        leftScale: clamp(0.75 + wobble, 0.62, 1.28),
        rightScale: clamp(1.24 - wobble, 0.62, 1.32),
        eyeTilt: 14 * (speedBias >= 0 ? 1 : -1),
        gazeX: clamp(inertia.gazeX + Math.cos(elapsed * 18) * 0.35, -1, 1),
        gazeY: clamp(inertia.gazeY + Math.sin(elapsed * 18) * 0.35, -1, 1),
        mouthOpen: 0.68,
        mouthWidth: 1.08,
        blush: 0.62,
        cheeks: true,
        tongue: false,
        faceY: basePose.faceY + inertia.faceOffsetY,
        rotationX,
        rotationY,
        rotationZ,
        squash,
      },
    };
  }

  if (inertia.mood === "wheee") {
    return {
      ...sample,
      blink: 0,
      faceLayers: undefined,
      effectPhase: elapsed,
      propAmount: 1,
      pose: {
        ...basePose,
        eye: "wide",
        mouth: "open",
        brows: "raised",
        prop: "sparkle",
        propSize: 1.1,
        propCount: 2,
        eyeSize: 1.28,
        leftScale: clamp(1 + speedBias * 0.14, 0.86, 1.16),
        rightScale: clamp(1 - speedBias * 0.14, 0.86, 1.16),
        eyeTilt: clamp(speedBias * 10, -10, 10),
        gazeX: inertia.gazeX,
        gazeY: clamp(inertia.gazeY + 0.15, -1, 1),
        mouthOpen: 0.92,
        mouthWidth: 1.18,
        tongue: true,
        cheeks: true,
        blush: 0.72,
        faceY: basePose.faceY + inertia.faceOffsetY,
        rotationX,
        rotationY,
        rotationZ,
        squash,
      },
    };
  }

  if (inertia.mood === "gliding") {
    return {
      ...sample,
      blink: 0,
      faceLayers: undefined,
      effectPhase: elapsed,
      propAmount: 0,
      pose: {
        ...basePose,
        eye: "wide",
        mouth: "open",
        brows: "raised",
        prop: "none",
        eyeSize: 1.22,
        leftScale: clamp(1 + speedBias * 0.1, 0.9, 1.12),
        rightScale: clamp(1 - speedBias * 0.1, 0.9, 1.12),
        eyeTilt: clamp(speedBias * 6, -6, 6),
        gazeX: inertia.gazeX,
        gazeY: inertia.gazeY,
        mouthOpen: 0.7,
        mouthWidth: 1.05,
        tongue: false,
        cheeks: true,
        blush: 0.45,
        faceY: basePose.faceY + inertia.faceOffsetY,
        rotationX,
        rotationY,
        rotationZ,
        squash,
      },
    };
  }

  // "lifted": picked up and hovering gently — wide curious eyes & cute "oh!" mouth.
  return {
    ...sample,
    blink: 0,
    faceLayers: undefined,
    effectPhase: elapsed,
    propAmount: 0,
    pose: {
      ...basePose,
      eye: "wide",
      mouth: "oh",
      brows: "raised",
      prop: "none",
      eyeSize: 1.16,
      leftScale: 1,
      rightScale: 1,
      eyeTilt: 0,
      gazeX: inertia.gazeX,
      gazeY: clamp(inertia.gazeY - 0.15, -1, 1),
      mouthOpen: 0.44,
      mouthWidth: 0.74,
      tongue: false,
      cheeks: false,
      blush: 0.25,
      faceY: basePose.faceY + inertia.faceOffsetY,
      rotationX,
      rotationY,
      rotationZ,
      squash,
    },
  };
}
