import {
  BASE_POSE,
  animationDuration,
  expressionDuration,
  type Animation,
  type Beat,
  type Expression,
  type Pose,
  type Step,
} from "./model.js";

export type WorkingAnimationCategory = "thinking" | "focus" | "payoff" | "pause";

export interface WorkingAnimationClip {
  id: string;
  name: string;
  category: WorkingAnimationCategory;
  description: string;
  expression: Expression;
}

/**
 * Matches PAPERCLIP_CHARACTER's idle-1 baseline faceScale and mouth stroke so
 * transitions between idle and working clips never pop visually.
 */
const WORKING_BASE_POSE: Pose = {
  ...BASE_POSE,
  faceScale: 0.74,
  mouthWidth: 1.12,
  mouthStroke: 1.6,
};

function pose(overrides: Partial<Pose> = {}): Pose {
  return { ...WORKING_BASE_POSE, ...overrides };
}

function beat(id: string, name: string, duration: number, overrides: Partial<Pose>): Beat {
  return { id, name, duration, pose: pose(overrides) };
}

/**
 * Calm, varied ClipLab working clips designed for persistent peripheral-vision
 * display in the sidebar agent grid: mostly thoughtful concentration and steady
 * focus, punctuated by quiet breathers and occasional happy payoff beats.
 */
export const WORKING_ANIMATION_CLIPS: readonly WorkingAnimationClip[] = [
  // --- Thinking & Pondering ---
  {
    id: "working-deep-think",
    name: "Deep Think",
    category: "thinking",
    description: "Furrowed concentration glancing up-right while pondering.",
    expression: {
      id: "working-deep-think",
      name: "Deep Think",
      description: "Furrowed concentration glancing up-right while pondering.",
      beats: [
        beat("w-deep-1", "Focus in", 1.5, {
          eye: "soft",
          brows: "worried",
          browLength: 0.85,
          mouth: "line",
          mouthWidth: 0.68,
          gazeX: 0.55,
          gazeY: 0.45,
          rotationZ: -5,
          rotationY: 6,
          rotationX: -3,
        }),
        beat("w-deep-2", "Ponder", 2.2, {
          eye: "soft",
          brows: "worried",
          browLength: 0.85,
          mouth: "oh",
          mouthOpen: 0.22,
          mouthWidth: 0.55,
          gazeX: 0.65,
          gazeY: 0.55,
          rotationZ: -7,
          rotationY: 8,
          rotationX: -5,
          squash: 0.99,
        }),
        beat("w-deep-3", "Settle", 1.7, {
          eye: "dot",
          brows: "none",
          mouth: "line",
          mouthWidth: 0.78,
          gazeX: 0.15,
          gazeY: 0.1,
          rotationZ: -2,
          rotationY: 2,
        }),
      ],
    },
  },
  {
    id: "working-curious-tilt",
    name: "Curious Tilt",
    category: "thinking",
    description: "Gentle head tilts and asymmetric curiosity figuring something out.",
    expression: {
      id: "working-curious-tilt",
      name: "Curious Tilt",
      description: "Gentle head tilts and asymmetric curiosity figuring something out.",
      beats: [
        beat("w-curious-1", "Tilt right", 1.6, {
          eye: "dot",
          leftScale: 0.84,
          rightScale: 1.08,
          mouth: "wave",
          mouthWidth: 0.82,
          gazeX: 0.25,
          gazeY: 0.15,
          rotationZ: 9,
          rotationY: 4,
          brows: "raised",
          browLength: 0.8,
        }),
        beat("w-curious-2", "Tilt left", 1.9, {
          eye: "soft",
          leftScale: 1.08,
          rightScale: 0.84,
          mouth: "line",
          mouthWidth: 0.7,
          gazeX: -0.25,
          gazeY: 0.1,
          rotationZ: -8,
          rotationY: -5,
        }),
        beat("w-curious-3", "Hmm nod", 1.7, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 0.92,
          rotationZ: 2,
          rotationX: 4,
        }),
      ],
    },
  },
  {
    id: "working-ponder-drift",
    name: "Pondering",
    category: "thinking",
    description: "Soft upward glance with a quiet question mark as an idea forms.",
    expression: {
      id: "working-ponder-drift",
      name: "Pondering",
      description: "Soft upward glance with a quiet question mark as an idea forms.",
      beats: [
        beat("w-ponder-1", "Drift up", 2.0, {
          eye: "soft",
          mouth: "oh",
          mouthOpen: 0.2,
          mouthWidth: 0.52,
          gazeX: -0.5,
          gazeY: 0.5,
          rotationZ: 5,
          rotationY: -7,
          rotationX: -4,
        }),
        beat("w-ponder-2", "Question", 1.8, {
          eye: "soft",
          mouth: "wave",
          mouthWidth: 0.75,
          gazeX: -0.35,
          gazeY: 0.45,
          rotationZ: 7,
          rotationY: -5,
          prop: "question",
          propSize: 0.82,
          propCount: 1,
        }),
        beat("w-ponder-3", "Collect", 1.8, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 0.88,
          gazeX: 0,
          gazeY: 0.1,
          rotationZ: 1,
        }),
      ],
    },
  },
  {
    id: "working-mulling",
    name: "Mulling It Over",
    category: "thinking",
    description: "Half-lidded calm weighing options left to right.",
    expression: {
      id: "working-mulling",
      name: "Mulling It Over",
      description: "Half-lidded calm weighing options left to right.",
      beats: [
        beat("w-mull-1", "Weigh left", 1.9, {
          eye: "half-lidded",
          mouth: "line",
          mouthWidth: 0.72,
          gazeX: -0.45,
          gazeY: 0.05,
          rotationY: -6,
          rotationZ: -3,
        }),
        beat("w-mull-2", "Weigh right", 1.9, {
          eye: "half-lidded",
          mouth: "line",
          mouthWidth: 0.66,
          gazeX: 0.45,
          gazeY: 0.12,
          rotationY: 6,
          rotationZ: 3,
        }),
        beat("w-mull-3", "Ease", 1.6, {
          eye: "soft",
          mouth: "smile",
          mouthWidth: 0.85,
          gazeX: 0,
          gazeY: 0,
        }),
      ],
    },
  },

  // --- Active Focus & Rhythm ---
  {
    id: "working-line-scan",
    name: "Reading & Scanning",
    category: "focus",
    description: "Smooth horizontal eye sweeps reading across lines.",
    expression: {
      id: "working-line-scan",
      name: "Reading & Scanning",
      description: "Smooth horizontal eye sweeps reading across lines.",
      beats: [
        beat("w-scan-1", "Scan left", 1.1, {
          eye: "soft",
          mouth: "line",
          mouthWidth: 0.68,
          gazeX: -0.65,
          gazeY: -0.25,
          rotationY: -8,
          rotationX: 5,
        }),
        beat("w-scan-2", "Scan across", 1.4, {
          eye: "soft",
          mouth: "line",
          mouthWidth: 0.68,
          gazeX: 0.65,
          gazeY: -0.22,
          rotationY: 8,
          rotationX: 5,
        }),
        beat("w-scan-3", "Next line", 1.1, {
          eye: "soft",
          mouth: "line",
          mouthWidth: 0.68,
          gazeX: -0.55,
          gazeY: -0.35,
          rotationY: -6,
          rotationX: 7,
        }),
        beat("w-scan-4", "Finish line", 1.4, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 0.84,
          gazeX: 0.35,
          gazeY: -0.2,
          rotationY: 4,
          rotationX: 3,
        }),
      ],
    },
  },
  {
    id: "working-tinker-rhythm",
    name: "Steady Rhythm",
    category: "focus",
    description: "Gentle typing and tinkering micro-bob in focused flow.",
    expression: {
      id: "working-tinker-rhythm",
      name: "Steady Rhythm",
      description: "Gentle typing and tinkering micro-bob in focused flow.",
      beats: [
        beat("w-tinker-1", "Tap down", 1.1, {
          eye: "soft",
          mouth: "line",
          mouthWidth: 0.7,
          gazeX: -0.18,
          gazeY: -0.28,
          rotationX: 6,
          rotationY: -3,
          squash: 0.965,
          faceY: -0.02,
        }),
        beat("w-tinker-2", "Tap up", 1.1, {
          eye: "dot",
          mouth: "line",
          mouthWidth: 0.72,
          gazeX: 0.18,
          gazeY: -0.22,
          rotationX: 2,
          rotationY: 3,
          squash: 1.02,
          faceY: 0.01,
        }),
        beat("w-tinker-3", "Tap down again", 1.2, {
          eye: "soft",
          mouth: "line",
          mouthWidth: 0.7,
          gazeX: 0.1,
          gazeY: -0.3,
          rotationX: 6,
          rotationY: 2,
          squash: 0.97,
          faceY: -0.02,
        }),
        beat("w-tinker-4", "Steady", 1.4, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 0.88,
          gazeX: 0,
          gazeY: -0.1,
          rotationX: 1,
          squash: 1.01,
        }),
      ],
    },
  },
  {
    id: "working-locked-in",
    name: "Locked In",
    category: "focus",
    description: "Subtle determined squint with steady, locked-in focus.",
    expression: {
      id: "working-locked-in",
      name: "Locked In",
      description: "Subtle determined squint with steady, locked-in focus.",
      beats: [
        beat("w-lock-1", "Narrow", 1.8, {
          eye: "dot",
          eyeHeight: 0.72,
          brows: "angry",
          browStroke: 0.85,
          browLength: 0.82,
          mouth: "line",
          mouthWidth: 0.62,
          gazeX: 0,
          gazeY: -0.12,
          rotationX: 5,
          squash: 0.985,
        }),
        beat("w-lock-2", "Concentrate", 2.0, {
          eye: "dot",
          eyeHeight: 0.68,
          brows: "angry",
          browStroke: 0.85,
          browLength: 0.82,
          mouth: "line",
          mouthWidth: 0.58,
          gazeX: 0.2,
          gazeY: -0.15,
          rotationX: 6,
          rotationY: 4,
          squash: 0.98,
        }),
        beat("w-lock-3", "Release", 1.6, {
          eye: "soft",
          brows: "none",
          mouth: "smile",
          mouthWidth: 0.86,
          gazeX: 0,
          gazeY: 0,
          rotationX: 1,
          squash: 1.01,
        }),
      ],
    },
  },
  {
    id: "working-double-check",
    name: "Double Check",
    category: "focus",
    description: "Glancing left and right to verify work, then a quiet nod.",
    expression: {
      id: "working-double-check",
      name: "Double Check",
      description: "Glancing left and right to verify work, then a quiet nod.",
      beats: [
        beat("w-check-1", "Check left", 1.3, {
          eye: "dot",
          mouth: "line",
          mouthWidth: 0.76,
          gazeX: -0.52,
          gazeY: -0.18,
          rotationY: -7,
          rotationZ: -3,
        }),
        beat("w-check-2", "Check right", 1.3, {
          eye: "dot",
          mouth: "line",
          mouthWidth: 0.76,
          gazeX: 0.52,
          gazeY: -0.18,
          rotationY: 7,
          rotationZ: 3,
        }),
        beat("w-check-3", "Nod yes", 1.2, {
          eye: "soft",
          mouth: "smile",
          mouthWidth: 1.02,
          rotationX: 7,
          squash: 0.975,
        }),
        beat("w-check-4", "Confirm", 1.4, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 1.08,
          rotationX: -2,
          squash: 1.015,
        }),
      ],
    },
  },

  // --- Payoff Beats & Calm Breathers ---
  {
    id: "working-aha-spark",
    name: "Aha! Spark",
    category: "payoff",
    description: "Brief eureka perk-up when a piece clicks into place.",
    expression: {
      id: "working-aha-spark",
      name: "Aha! Spark",
      description: "Brief eureka perk-up when a piece clicks into place.",
      beats: [
        beat("w-aha-1", "Puzzling", 1.4, {
          eye: "soft",
          brows: "worried",
          browLength: 0.8,
          mouth: "oh",
          mouthOpen: 0.2,
          mouthWidth: 0.54,
          gazeX: 0.3,
          gazeY: 0.35,
          rotationZ: -5,
        }),
        beat("w-aha-2", "Eureka", 1.6, {
          eye: "wide",
          eyeSize: 1.12,
          brows: "raised",
          mouth: "open",
          mouthOpen: 0.52,
          mouthWidth: 0.96,
          gazeX: 0,
          gazeY: 0.15,
          rotationZ: 4,
          rotationX: -5,
          squash: 1.045,
          prop: "sparkle",
          propSize: 0.85,
          propCount: 1,
        }),
        beat("w-aha-3", "Pleased", 2.0, {
          eye: "dot",
          brows: "none",
          mouth: "smile",
          mouthWidth: 1.14,
          blush: 0.25,
          rotationZ: 1,
          squash: 1,
        }),
      ],
    },
  },
  {
    id: "working-happy-payoff",
    name: "Happy Payoff",
    category: "payoff",
    description: "Contented little bounce and bright smile on a win.",
    expression: {
      id: "working-happy-payoff",
      name: "Happy Payoff",
      description: "Contented little bounce and bright smile on a win.",
      beats: [
        beat("w-payoff-1", "Click", 1.1, {
          eye: "dot",
          mouth: "open",
          mouthOpen: 0.52,
          mouthWidth: 1.06,
          rotationZ: -4,
          squash: 1.04,
          blush: 0.3,
        }),
        beat("w-payoff-2", "Delight", 1.9, {
          eye: "arc-up",
          mouth: "u-smile",
          mouthOpen: 0.55,
          mouthWidth: 1.12,
          cheeks: true,
          blush: 0.45,
          rotationZ: 5,
          squash: 0.97,
          prop: "sparkle",
          propSize: 0.82,
          propCount: 1,
        }),
        beat("w-payoff-3", "Warm glow", 2.2, {
          eye: "soft",
          mouth: "smile",
          mouthWidth: 1.14,
          blush: 0.22,
          rotationZ: -1,
          squash: 1.01,
        }),
      ],
    },
  },
  {
    id: "working-quiet-grin",
    name: "Quiet Satisfaction",
    category: "payoff",
    description: "Warm, understated smile after a step lands cleanly.",
    expression: {
      id: "working-quiet-grin",
      name: "Quiet Satisfaction",
      description: "Warm, understated smile after a step lands cleanly.",
      beats: [
        beat("w-grin-1", "Review", 1.5, {
          eye: "soft",
          mouth: "line",
          mouthWidth: 0.78,
          gazeX: 0.15,
          gazeY: -0.12,
          rotationX: 3,
        }),
        beat("w-grin-2", "Content", 2.0, {
          eye: "arc-up",
          mouth: "smile",
          mouthWidth: 1.16,
          blush: 0.32,
          cheeks: true,
          rotationZ: 4,
          rotationX: -2,
          squash: 1.025,
        }),
        beat("w-grin-3", "Back to it", 1.7, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 1.0,
          rotationZ: 0,
          squash: 1,
        }),
      ],
    },
  },
  {
    id: "working-quiet-breath",
    name: "Quiet Contemplation",
    category: "pause",
    description: "Calm, unhurried breathing pause between working beats.",
    expression: {
      id: "working-quiet-breath",
      name: "Quiet Contemplation",
      description: "Calm, unhurried breathing pause between working beats.",
      beats: [
        beat("w-breath-1", "Breathe in", 2.0, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 0.96,
          gazeX: 0.12,
          gazeY: 0.04,
          rotationZ: -2,
          squash: 1.025,
          faceY: 0.01,
        }),
        beat("w-breath-2", "Hold calm", 1.8, {
          eye: "soft",
          mouth: "smile",
          mouthWidth: 0.94,
          gazeX: -0.1,
          gazeY: -0.02,
          rotationZ: 2,
          squash: 0.985,
          faceY: -0.008,
        }),
        beat("w-breath-3", "Breathe out", 2.0, {
          eye: "dot",
          mouth: "smile",
          mouthWidth: 0.98,
          gazeX: 0,
          gazeY: 0,
          rotationZ: 0,
          squash: 1,
          faceY: 0,
        }),
      ],
    },
  },
];

export const WORKING_EXPRESSIONS: readonly Expression[] = WORKING_ANIMATION_CLIPS.map((clip) => clip.expression);

export const WORKING_CLIP_ANIMATIONS: readonly Animation[] = WORKING_ANIMATION_CLIPS.map((clip) => ({
  id: clip.id,
  name: clip.name,
  loop: true,
  steps: [
    {
      id: `${clip.id}-step-1`,
      expressionId: clip.expression.id,
      duration: expressionDuration(clip.expression),
    },
  ],
}));

/** Deterministic FNV-1a 32-bit hash for per-agent seeding. */
export function hashWorkingSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(initialSeed: number): () => number {
  let state = initialSeed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

const THINKING_AND_FOCUS_CLIPS = WORKING_ANIMATION_CLIPS.filter(
  (clip) => clip.category === "thinking" || clip.category === "focus",
);
const PAYOFF_CLIPS = WORKING_ANIMATION_CLIPS.filter((clip) => clip.category === "payoff");
const PAUSE_CLIP = WORKING_ANIMATION_CLIPS.find((clip) => clip.category === "pause")!;

/**
 * Builds a deterministic, naturally paced looping `working` animation for a
 * specific agent seed. Mostly thinking & focused clips, interleaved with quiet
 * contemplation breathers and occasional happy payoff beats.
 */
export function buildWorkingAnimationForSeed(seed: string): Animation {
  const rng = mulberry32(hashWorkingSeed(seed));
  const workOrder = shuffleWithRng(THINKING_AND_FOCUS_CLIPS, rng);
  const payoffOrder = shuffleWithRng(PAYOFF_CLIPS, rng);

  // Interleave: 2 work clips -> calm pause -> 2 work clips -> payoff -> calm pause
  // -> 2 work clips -> payoff -> 2 work clips -> calm pause -> payoff.
  const sequence: WorkingAnimationClip[] = [
    workOrder[0]!,
    workOrder[1]!,
    PAUSE_CLIP,
    workOrder[2]!,
    workOrder[3]!,
    payoffOrder[0]!,
    PAUSE_CLIP,
    workOrder[4]!,
    workOrder[5]!,
    payoffOrder[1 % payoffOrder.length]!,
    workOrder[6]!,
    workOrder[7]!,
    PAUSE_CLIP,
    payoffOrder[2 % payoffOrder.length]!,
  ];

  const steps: Step[] = sequence.map((clip, index) => ({
    id: `working-seq-${index + 1}`,
    expressionId: clip.expression.id,
    duration: expressionDuration(clip.expression),
  }));

  return {
    id: "working",
    name: "Working",
    loop: true,
    steps,
  };
}

/**
 * Deterministic initial playback offset (in seconds) within an animation's
 * cycle so multiple working agents never move in synchronized lockstep.
 */
export function workingPhaseOffset(seed: string, animation: Animation): number {
  const total = animationDuration(animation);
  if (!Number.isFinite(total) || total <= 0) return 0;
  // Mix with a second salt so phase is independent of the shuffle's first draw.
  const hash = hashWorkingSeed(`${seed}:phase`);
  return (hash / 4294967296) * total;
}
