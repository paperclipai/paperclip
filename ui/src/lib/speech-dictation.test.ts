import { describe, expect, it } from "vitest";
import {
  appendDictatedText,
  dictationPreviewCssContent,
  dictationErrorMessage,
  getSpeechRecognitionConstructor,
  readDictationEvent,
} from "./speech-dictation";

describe("speech dictation helpers", () => {
  it("finds the standard or prefixed recognition constructor", () => {
    class Standard {}
    class Prefixed {}
    expect(getSpeechRecognitionConstructor({ SpeechRecognition: Standard, webkitSpeechRecognition: Prefixed })).toBe(Standard);
    expect(getSpeechRecognitionConstructor({ webkitSpeechRecognition: Prefixed })).toBe(Prefixed);
    expect(getSpeechRecognitionConstructor({})).toBeNull();
    expect(getSpeechRecognitionConstructor(undefined)).toBeNull();
  });

  it("appends phrases with exactly one separating space", () => {
    expect(appendDictatedText("", " hello  world ")).toBe("hello world");
    expect(appendDictatedText("Fix the", "login bug")).toBe("Fix the login bug");
    expect(appendDictatedText("First line\n", "second")).toBe("First line\nsecond");
    expect(appendDictatedText("Keep", "   ")).toBe("Keep");
  });

  it("quotes the live preview as a CSS string that continues the draft", () => {
    expect(dictationPreviewCssContent("Fix the", "login")).toBe('" login"');
    expect(dictationPreviewCssContent("", "  open  settings ")).toBe('"open settings"');
    expect(dictationPreviewCssContent("Line\n", "next")).toBe('"next"');
    expect(dictationPreviewCssContent("", 'say "hi" \\ there')).toBe('"say \\"hi\\" \\\\ there"');
    expect(dictationPreviewCssContent("Draft", "   ")).toBeNull();
  });

  it("splits new final text from interim text", () => {
    const result = (transcript: string, isFinal: boolean) => Object.assign([{ transcript }], { isFinal });
    const event = {
      resultIndex: 1,
      results: [result("already handled", true), result("open the ", true), result("settings", false)],
    };
    expect(readDictationEvent(event)).toEqual({ finalText: "open the", interimText: "settings" });
  });

  it("keeps unchanged interim words before resultIndex in the preview", () => {
    const result = (transcript: string, isFinal: boolean) => Object.assign([{ transcript }], { isFinal });
    const event = {
      resultIndex: 2,
      results: [result("already handled", true), result("open the ", false), result("settings page", false)],
    };
    expect(readDictationEvent(event)).toEqual({ finalText: "", interimText: "open the settings page" });
  });

  it("keeps silent stops quiet and explains real errors", () => {
    expect(dictationErrorMessage("no-speech")).toBeNull();
    expect(dictationErrorMessage("aborted")).toBeNull();
    expect(dictationErrorMessage("not-allowed")).toMatch(/Microphone access was denied/);
    expect(dictationErrorMessage("something-new")).toMatch(/Try again/);
    expect(dictationErrorMessage("network")).toMatch(/isn't available right now/);
  });
});
