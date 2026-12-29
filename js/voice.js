// Voice prompts: native Android TextToSpeech via platform.js, with Web Speech API (vi-VN) fallback.
// Falls back to text-only when the device has no Vietnamese voice.

import {
  isNative,
  isVietnameseTtsAvailable,
  speak as platformSpeak,
  stopSpeaking as platformStopSpeaking,
} from "./platform.js";

const VI_VOICE_RE = /^vi([-_]|$)/i;

let viVoice = null;
let checked = false;
let nativeStatus = null; // "voice" | "text-only" | "unsupported"
let nativeEngine = null;

function pickWeb() {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  const voices = speechSynthesis.getVoices();
  viVoice =
    voices.find((v) => VI_VOICE_RE.test(v.lang) && v.localService) ||
    voices.find((v) => VI_VOICE_RE.test(v.lang)) ||
    null;
  checked = voices.length > 0;
}

if (typeof window !== "undefined" && "speechSynthesis" in window) {
  pickWeb();
  speechSynthesis.addEventListener?.("voiceschanged", pickWeb);
}

/** Initialize voice availability (especially important for native Android TTS). */
export async function initVoice() {
  if (isNative()) {
    try {
      const res = await isVietnameseTtsAvailable();
      const available = Boolean(res?.available);
      nativeStatus = available ? "voice" : "text-only";
      nativeEngine = available ? (res?.engine || "Android TTS (vi-VN)") : null;
    } catch {
      nativeStatus = "unsupported";
      nativeEngine = null;
    }
    return { status: nativeStatus, name: nativeEngine };
  }
  pickWeb();
  return { status: voiceStatus(), name: voiceName() };
}

/** "voice" | "text-only" | "unsupported" */
export function voiceStatus() {
  if (isNative()) return nativeStatus || "voice";
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return "unsupported";
  if (!checked) pickWeb();
  return viVoice ? "voice" : "text-only";
}

export function voiceName() {
  if (isNative()) return nativeEngine;
  return viVoice ? `${viVoice.name} (${viVoice.lang})` : null;
}

/** Speak text if enabled and a Vietnamese voice exists (`queue`: after the current sentence). Returns true if spoken. */
export function speak(text, enabled = true, { urgent = false, rate = 1, queue = false } = {}) {
  if (!enabled || !text) return false;
  if (isNative()) {
    if (nativeStatus === "unsupported" || nativeStatus === "text-only") return false;
    void platformSpeak(String(text), { urgent: Boolean(urgent), rate });
    return true;
  }
  if (voiceStatus() !== "voice") return false;
  try {
    if (!queue) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text));
    u.lang = viVoice.lang || "vi-VN";
    u.voice = viVoice;
    u.rate = Number.isFinite(rate) ? rate : 1;
    speechSynthesis.speak(u);
    return true;
  } catch {
    return false;
  }
}

export function stopSpeaking() {
  void platformStopSpeaking();
}
