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

export function getSpeechRecognitionConstructor(
  scope: unknown = typeof window === "undefined" ? undefined : window,
): DictationRecognitionConstructor | null {
  if (!scope || typeof scope !== "object") return null;
  const candidate = (scope as Record<string, unknown>).SpeechRecognition
    ?? (scope as Record<string, unknown>).webkitSpeechRecognition;
  return typeof candidate === "function" ? (candidate as DictationRecognitionConstructor) : null;
}

export function appendDictatedText(draft: string, phrase: string): string {
  const text = phrase.replace(/\s+/g, " ").trim();
  if (!text) return draft;
  if (!draft || /\s$/.test(draft)) return `${draft}${text}`;
  return `${draft} ${text}`;
}

export function dictationPreviewCssContent(draft: string, interimText: string): string | null {
  const text = interimText.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const preview = draft && !/\s$/.test(draft) ? ` ${text}` : text;
  return `"${preview.replace(/[\\"]/g, "\\$&")}"`;
}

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
