// Browser speech-to-text (Web Speech API) helpers for composer dictation.
// The DOM lib does not ship SpeechRecognition types, so this file declares the
// small subset the composer uses.

export interface DictationRecognitionAlternative {
  transcript: string;
}

export interface DictationRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: DictationRecognitionAlternative;
}

export interface DictationRecognitionEvent {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    [index: number]: DictationRecognitionResult;
  };
}

export interface DictationRecognitionErrorEvent {
  readonly error: string;
}

export interface DictationRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: DictationRecognitionEvent) => void) | null;
  onerror: ((event: DictationRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type DictationRecognitionConstructor = new () => DictationRecognition;

/** Returns the browser's speech recognition constructor, or null when dictation is unsupported. */
export function getSpeechRecognitionConstructor(
  scope: unknown = typeof window === "undefined" ? undefined : window,
): DictationRecognitionConstructor | null {
  if (!scope || typeof scope !== "object") return null;
  const candidate = (scope as Record<string, unknown>).SpeechRecognition
    ?? (scope as Record<string, unknown>).webkitSpeechRecognition;
  return typeof candidate === "function" ? (candidate as DictationRecognitionConstructor) : null;
}

/** Appends one dictated phrase to the draft with one separating space. */
export function appendDictatedText(draft: string, phrase: string): string {
  const text = phrase.replace(/\s+/g, " ").trim();
  if (!text) return draft;
  if (!draft || /\s$/.test(draft)) return `${draft}${text}`;
  return `${draft} ${text}`;
}

/**
 * Builds the CSS string for the live dictation preview, which is drawn as a
 * faint continuation of the draft. Returns null when there is nothing to show.
 */
export function dictationPreviewCssContent(draft: string, interimText: string): string | null {
  const text = interimText.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const preview = draft && !/\s$/.test(draft) ? ` ${text}` : text;
  return `"${preview.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * Splits a recognition event into newly final text and the current interim text.
 * `resultIndex` is only the first result that changed: final text before it was
 * already reported, but every interim result is part of the current preview.
 */
export function readDictationEvent(event: DictationRecognitionEvent): { finalText: string; interimText: string } {
  let finalText = "";
  let interimText = "";
  for (let index = 0; index < event.results.length; index += 1) {
    const result = event.results[index];
    const transcript = result?.[0]?.transcript ?? "";
    if (!result?.isFinal) interimText += transcript;
    else if (index >= event.resultIndex) finalText += transcript;
  }
  return { finalText: finalText.trim(), interimText: interimText.trim() };
}

/** Maps a recognition error code to a short message, or null when the user needs no message. */
export function dictationErrorMessage(code: string): string | null {
  switch (code) {
    case "aborted":
    case "no-speech":
      return null;
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was denied. Allow access in your browser, then try again.";
    case "audio-capture":
      return "No microphone was found.";
    case "network":
      return "Speech recognition isn't available right now. Check your connection, or try another browser.";
    case "language-not-supported":
      return "Dictation does not support this language in this browser.";
    default:
      return "Dictation stopped because of an error. Try again.";
  }
}
