import { useCallback, useEffect, useRef, useState } from "react";
import {
  dictationErrorMessage,
  getSpeechRecognitionConstructor,
  readDictationEvent,
  type DictationRecognition,
  type DictationRecognitionConstructor,
} from "@/lib/speech-dictation";

interface UseSpeechDictationOptions {
  /** Receives each finished phrase. */
  onFinalText: (text: string) => void;
}

export interface SpeechDictation {
  supported: boolean;
  listening: boolean;
  interimText: string;
  error: string | null;
  /** Stops listening and keeps the phrase that is in progress. */
  stop: () => void;
  /** Stops listening and discards the phrase that is in progress. */
  cancel: () => void;
  toggle: () => void;
  clearError: () => void;
}

export function useSpeechDictation({ onFinalText }: UseSpeechDictationOptions): SpeechDictation {
  const [Recognition] = useState<DictationRecognitionConstructor | null>(getSpeechRecognitionConstructor);
  const recognitionRef = useRef<DictationRecognition | null>(null);
  const onFinalTextRef = useRef(onFinalText);
  onFinalTextRef.current = onFinalText;
  const [listening, setListening] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const detach = useCallback((recognition: DictationRecognition) => {
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    if (recognitionRef.current === recognition) recognitionRef.current = null;
  }, []);

  const start = useCallback(() => {
    if (!Recognition || recognitionRef.current) return;
    const recognition = new Recognition();
    recognition.lang = typeof navigator === "undefined" ? "" : navigator.language ?? "";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      if (recognitionRef.current !== recognition) return;
      const { finalText, interimText: interim } = readDictationEvent(event);
      if (finalText) onFinalTextRef.current(finalText);
      setInterimText(interim);
    };
    recognition.onerror = (event) => {
      if (recognitionRef.current !== recognition) return;
      const message = dictationErrorMessage(event.error);
      if (message) setError(message);
    };
    recognition.onend = () => {
      detach(recognition);
      setListening(false);
      setInterimText("");
    };
    recognitionRef.current = recognition;
    setError(null);
    setInterimText("");
    try {
      recognition.start();
      setListening(true);
    } catch {
      detach(recognition);
      setListening(false);
      setError("Dictation could not start. Try again.");
    }
  }, [Recognition, detach]);

  const stop = useCallback(() => {
    // Keep the handlers so the browser can deliver the last final phrase before `end`.
    recognitionRef.current?.stop();
  }, []);

  const cancel = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    detach(recognition);
    recognition.abort();
    setListening(false);
    setInterimText("");
  }, [detach]);

  const toggle = useCallback(() => {
    if (recognitionRef.current) stop();
    else start();
  }, [start, stop]);

  const clearError = useCallback(() => setError(null), []);

  useEffect(() => () => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    detach(recognition);
    recognition.abort();
  }, [detach]);

  return {
    supported: Recognition !== null,
    listening,
    interimText,
    error,
    stop,
    cancel,
    toggle,
    clearError,
  };
}
