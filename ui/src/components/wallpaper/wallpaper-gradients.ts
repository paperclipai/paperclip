// Adapted from Kortix CompanyOS (Elastic License 2.0), https://github.com/kortix-ai/CompanyOS

/** Where the color sits on the page. */
export const GRADIENT_PATTERNS = [
  'bloom',
  'beam',
  'sheet',
  'bands',
  'horizon',
  'arc',
  'mesh',
  'clouds',
  'sky',
] as const;
export type GradientPattern = (typeof GRADIENT_PATTERNS)[number];

export type GradientFinish = "dither" | "grain";

export const GRADIENT_MAX_COLORS = 5;

export interface GradientConfig {
  pattern: GradientPattern;
  finish: GradientFinish;
  /**
   * 1–5 hex colors, ordered from the faint edge of the shape to its core.
   * The page background shows through wherever the shape is absent, so a
   * palette never names the background.
   */
  colors: string[];
  /** Colors for light themes. Falls back to `colors`. */
  lightColors?: string[];
  /** 0–1: how much of the shape is cleared behind the centered content. */
  calm: number;
  /** `bloom` and `sheet`: the corner the color grows from, in 0–1 page space. */
  anchor?: [number, number];
  /** Canvas opacity. Defaults to 50%. */
  opacity?: number;
}

export const DEFAULT_WALLPAPER_OPACITY = 0.5;

export type GradientWallpaperId =
  | 'ember'
  | 'prism'
  | 'tide'
  | 'aurora'
  | 'dusk'
  | 'eclipse'
  | 'lagoon'
  | 'cumulus'
  | 'moss'
  | 'iris';

export const GRADIENT_PRESETS: Record<GradientWallpaperId, GradientConfig> = {
  // An orange bloom dithered out of the bottom-right corner.
  ember: {
    pattern: 'bloom',
    finish: 'dither',
    colors: ['#6b1d07', '#b8400f', '#f0661c', '#ffb37a'],
    lightColors: ['#ffc9a3', '#ff9d5c', '#f4701f', '#d9500b'],
    calm: 0.35,
    anchor: [1, 1],
  },
  // A spectral beam crossing the page: blue haze above, a hot edge below.
  prism: {
    pattern: 'beam',
    finish: 'dither',
    colors: ['#16307a', '#2f7fd6', '#e6dfc4', '#f08a3c', '#d7263d'],
    lightColors: ['#9db8f2', '#4f93e0', '#f2d9a0', '#f08a3c', '#d7263d'],
    calm: 0.5,
  },
  // A deep-blue sheet rising from the bottom-right corner.
  tide: {
    pattern: 'sheet',
    finish: 'dither',
    colors: ['#0d2350', '#1f4f9e', '#4f8fd8', '#9cc3f0'],
    lightColors: ['#c3d8f5', '#7fb0ea', '#3f7fd0', '#1f4f9e'],
    calm: 0.4,
    anchor: [1, 1],
  },
  // Flowing vertical color bands with film grain.
  aurora: {
    pattern: 'bands',
    finish: 'grain',
    // Dark: no orange. Half-covered orange over a near-black page turns brown.
    colors: ['#22b8cf', '#3b5bdb', '#7950f2', '#e64980', '#22b8cf'],
    lightColors: ['#e8502a', '#2f9e6b', '#35bfd0', '#3b5bdb', '#9b5de5'],
    calm: 0.8,
  },
  // A red horizon between grey haze and a navy ground.
  dusk: {
    pattern: 'horizon',
    finish: 'grain',
    colors: ['#1b1f4b', '#c8324e', '#ff8a7a', '#b9b9c2'],
    lightColors: ['#6b70b8', '#d6455f', '#ff9d8f', '#d9d9e0'],
    calm: 0.3,
  },
  // The lit rim of a sphere rising from the bottom edge.
  eclipse: {
    pattern: 'arc',
    finish: 'grain',
    colors: ['#5b2333', '#c94f35', '#f08a52', '#ffd9a8'],
    lightColors: ['#f7d6c6', '#f2a37c', '#ee7f4f', '#f9b877'],
    calm: 0.3,
  },
  // Teal and green light pooled in the corners.
  lagoon: {
    pattern: 'mesh',
    finish: 'grain',
    colors: ['#0b5c56', '#12b886', '#2fb8cc', '#9be8d8'],
    calm: 0.75,
  },
  // Dithered clouds on the lower half of the page.
  cumulus: {
    pattern: 'clouds',
    finish: 'dither',
    // Dark: no near-white core. It glares on a dark page.
    colors: ['#1d3fb8', '#2a52c9', '#4f7dff', '#a9c4ff'],
    lightColors: ['#d3e0ff', '#a9c4ff', '#6f95ff', '#4f7dff'],
    calm: 0.7,
  },
  // Green ribbons, dithered.
  moss: {
    pattern: 'bands',
    finish: 'dither',
    colors: ['#1f3d0c', '#4c7a12', '#86c232', '#4c7a12'],
    lightColors: ['#d9efb0', '#a9d85c', '#74b816', '#a9d85c'],
    calm: 0.85,
  },
  // A violet bloom from the top-right corner, smooth.
  iris: {
    pattern: 'bloom',
    finish: 'grain',
    colors: ['#352a85', '#6652e0', '#a78bfa', '#ead7ff'],
    lightColors: ['#e3d4ff', '#b79cfb', '#7d68ea', '#4c3cb8'],
    calm: 0.35,
    anchor: [1, 0],
  },
};

/** The palette a config draws with in the given theme. */
export function gradientColors(config: GradientConfig, isDark: boolean): string[] {
  return isDark ? config.colors : (config.lightColors ?? config.colors);
}
