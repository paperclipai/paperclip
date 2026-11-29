import { useId, useState } from "react";
import { Languages } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  DISPLAY_LOCALES,
  displayText,
  getDisplayLocale,
  setDisplayLocale,
  type DisplayLocale,
} from "@/i18n/display-text";

const LANGUAGE_NAMES: Record<DisplayLocale, string> = {
  en: "English",
  fr: "Français",
};

function isDisplayLocale(value: string): value is DisplayLocale {
  return (DISPLAY_LOCALES as readonly string[]).includes(value);
}

interface DisplayLanguageSelectProps {
  className?: string;
  /**
   * The language change reloads the page, and many forms keep their drafts only in
   * React state. Ask first unless the page cannot hold edits (the sign-in page).
   */
  askBeforeReload?: boolean;
  onLocaleChange?: (locale: DisplayLocale) => void;
}

function reloadPage() {
  window.location.reload();
}

function confirmReload(): boolean {
  return window.confirm(
    displayText("Changing the language reloads the page. Unsaved changes on this page will be lost. Continue?"),
  );
}

export function DisplayLanguageSelect({
  className,
  askBeforeReload = true,
  onLocaleChange = reloadPage,
}: DisplayLanguageSelectProps) {
  const [locale, setLocale] = useState(getDisplayLocale);
  const [saveFailed, setSaveFailed] = useState(false);
  const errorId = useId();
  return (
    <div>
      <label className={cn("flex items-center gap-2 text-sm text-muted-foreground", className)}>
        <span className="flex size-5 shrink-0 items-center justify-center">
          <Languages className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate">Language</span>
        <select
          data-no-translate
          value={locale}
          aria-describedby={saveFailed ? errorId : undefined}
          onChange={(event) => {
            const nextLocale = event.target.value;
            if (!isDisplayLocale(nextLocale) || nextLocale === locale) return;
            if (askBeforeReload && !confirmReload()) return;
            if (!setDisplayLocale(nextLocale)) {
              setSaveFailed(true);
              return;
            }
            setLocale(nextLocale);
            setSaveFailed(false);
            onLocaleChange(nextLocale);
          }}
          className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
        >
          {DISPLAY_LOCALES.map((option) => (
            <option key={option} value={option} lang={option}>
              {LANGUAGE_NAMES[option]}
            </option>
          ))}
        </select>
      </label>
      {saveFailed && (
        <p id={errorId} role="alert" className="mt-1 px-2.5 text-xs text-destructive">
          Your browser could not save the language choice. Check its storage settings and try again.
        </p>
      )}
    </div>
  );
}
