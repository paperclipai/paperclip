import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { uiRefresh } from "@/lib/ui-refresh";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";

type Theme = "light" | "dark";
type ThemePreference = Theme | "system";
const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

interface ThemeContextValue {
  theme: Theme;
  preference: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  toggleTheme: () => void;
}

const THEME_STORAGE_KEY = DEVICE_STORAGE_KEYS.theme;
let themeFrame: number | undefined;
const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function resolveThemeFromDocument(): Theme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function hasStoredTheme(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark";
  } catch {
    return false;
  }
}

function applyTheme(theme: Theme) {
  if (typeof document === "undefined") return;
  const isDark = theme === "dark";
  const root = document.documentElement;
  if (uiRefresh && root.classList.contains("dark") !== isDark && typeof requestAnimationFrame === "function") {
    root.dataset.themeSwitching = "";
    if (themeFrame !== undefined) cancelAnimationFrame(themeFrame);
    themeFrame = requestAnimationFrame(() => {
      themeFrame = requestAnimationFrame(() => { delete root.dataset.themeSwitching; });
    });
  }
  root.classList.toggle("dark", isDark);
  root.style.colorScheme = isDark ? "dark" : "light";
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta instanceof HTMLMetaElement) {
    const paper = uiRefresh ? getComputedStyle(root).getPropertyValue("--background").trim() : (isDark ? "#18181b" : "#ffffff");
    if (paper) themeColorMeta.setAttribute("content", paper);
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => resolveThemeFromDocument());
  const [hasExplicitChoice, setHasExplicitChoice] = useState(hasStoredTheme);
  const preference = hasExplicitChoice ? theme : "system";

  const setTheme = useCallback((nextTheme: ThemePreference) => {
    setHasExplicitChoice(nextTheme !== "system");
    if (nextTheme === "system") {
      setThemeState(window.matchMedia?.(DARK_MEDIA_QUERY).matches ? "dark" : "light");
    } else {
      setThemeState(nextTheme);
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setHasExplicitChoice(true);
    setThemeState((current) => (current === "dark" ? "light" : "dark"));
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    try {
      if (preference === "system") localStorage.removeItem(THEME_STORAGE_KEY);
      else localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // Ignore local storage write failures in restricted environments.
    }
  }, [preference]);

  // When the user has not made an explicit choice, follow OS-level
  // `prefers-color-scheme` changes so the UI flips alongside the OS theme.
  useEffect(() => {
    if (hasExplicitChoice) return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(DARK_MEDIA_QUERY);
    const handleChange = (event: MediaQueryListEvent) => {
      setThemeState(event.matches ? "dark" : "light");
    };
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [hasExplicitChoice]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      preference,
      setTheme,
      toggleTheme,
    }),
    [theme, preference, setTheme, toggleTheme],
  );

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within ThemeProvider");
  }
  return context;
}

/**
 * The current theme, re-rendering on change. Outside a ThemeProvider (tests,
 * isolated stories) it falls back to the document's class.
 */
export function useResolvedTheme(): Theme {
  return useContext(ThemeContext)?.theme ?? resolveThemeFromDocument();
}
