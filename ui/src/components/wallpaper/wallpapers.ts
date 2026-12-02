// Adapted from Kortix CompanyOS (Elastic License 2.0), https://github.com/kortix-ai/CompanyOS

import { GRADIENT_PRESETS, type GradientConfig, type GradientWallpaperId } from "./wallpaper-gradients";

export type WallpaperId = "dither" | GradientWallpaperId | "blank";
export const DEFAULT_WALLPAPER_ID = "dither";

interface Wallpaper {
  id: WallpaperId;
  name: string;
  gradient?: GradientConfig;
}

const GRADIENT_NAMES: Record<GradientWallpaperId, string> = {
  ember: 'Ember',
  prism: 'Prism',
  tide: 'Tide',
  aurora: 'Aurora',
  dusk: 'Dusk',
  eclipse: 'Eclipse',
  lagoon: 'Lagoon',
  cumulus: 'Cumulus',
  moss: 'Moss',
  iris: 'Iris',
};

export const WALLPAPERS: readonly Wallpaper[] = [
  {
    id: DEFAULT_WALLPAPER_ID,
    name: "Dither",
    gradient: {
      pattern: "sky",
      finish: "dither",
      colors: ["#84858d"],
      lightColors: ["#55565d"],
      calm: 0,
      opacity: 0.1,
    },
  },
  ...(Object.keys(GRADIENT_PRESETS) as GradientWallpaperId[]).map((id) => ({
    id,
    name: GRADIENT_NAMES[id],
    gradient: GRADIENT_PRESETS[id],
  })),
  { id: "blank", name: "Blank" },
];

export function getSelectableWallpaper(id: string | null): Wallpaper {
  return WALLPAPERS.find((wallpaper) => wallpaper.id === id) ?? WALLPAPERS[0]!;
}

export function wallpaperThumbnail(id: WallpaperId, theme: "light" | "dark"): string {
  const extension = id === DEFAULT_WALLPAPER_ID ? "jpg" : "webp";
  return `${import.meta.env.BASE_URL}wallpapers/${id}-${theme}.${extension}`;
}
