// Platform bridge for caMap (Capacitor Android native + Web/PWA fallback).
// Implements 100% of platform_bridge_contract.md.

const HAPTIC_PATTERNS = {
  click: 15,
  turn: [40, 80, 40],
  hazard: [140, 90, 140],
  offroute: 220,
};

const VI_VOICE_RE = /^vi([-_]|$)/i;

let serverInfo = null;
let deviceProfile = null;
let wakeLockSentinel = null;
let wakeLockRequested = false;
let visibilityBound = false;
let visibilityHandler = null;
let listenerHandles = [];

/** Returns true when running inside the Capacitor native shell. */
export function isNative() {
  return Boolean(globalThis.window?.Capacitor?.isNativePlatform?.());
}

function getPlugin(name) {
  return globalThis.window?.Capacitor?.Plugins?.[name] ?? null;
}

function applySafeArea(ev) {
  const style = globalThis.document?.documentElement?.style;
  if (!style || !ev) return;
  if (typeof ev.safeTop === "number" && Number.isFinite(ev.safeTop)) {
    style.setProperty("--safe-top", `${ev.safeTop}px`);
  }
  if (typeof ev.safeBottom === "number" && Number.isFinite(ev.safeBottom)) {
    style.setProperty("--safe-bottom", `${ev.safeBottom}px`);
  }
}

async function acquireWakeLock() {
  const wakeLock = globalThis.navigator?.wakeLock;
  if (!wakeLock?.request || wakeLockSentinel) return wakeLockSentinel;
  try {
    const sentinel = await wakeLock.request("screen");
    wakeLockSentinel = sentinel;
    sentinel?.addEventListener?.("release", () => {
      if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
    });
    return sentinel;
  } catch {
    return null;
  }
}

async function releaseWakeLock() {
  wakeLockRequested = false;
  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  if (sentinel?.release) {
    try {
      await sentinel.release();
    } catch {
      // Ignore release errors when document is already backgrounded
    }
  }
}

function ensureVisibilityWakeLockListener() {
  if (visibilityBound || !globalThis.document?.addEventListener) return;
  visibilityHandler = () => {
    if (
      globalThis.document?.visibilityState === "visible" &&
      wakeLockRequested &&
      !wakeLockSentinel
    ) {
      void acquireWakeLock();
    }
  };
  globalThis.document.addEventListener("visibilitychange", visibilityHandler);
  visibilityBound = true;
}

function clearNativeListeners() {
  const handles = listenerHandles;
  listenerHandles = [];
  for (const h of handles) {
    Promise.resolve(h)
      .then((resolved) => resolved?.remove?.())
      .catch(() => {});
  }
}

function normalizeGeoPosition(pos) {
  const c = pos?.coords || {};
  return {
    lat: c.latitude,
    lon: c.longitude,
    accuracy: c.accuracy ?? null,
    speed: c.speed ?? null,
    heading: c.heading ?? null,
    timestamp: pos?.timestamp ?? Date.now(),
  };
}

/**
 * Initialize platform services, device profile, safe areas, asset server info,
 * and system listeners.
 */
export async function initPlatform({ onBack, onAmbientLight, onSafeArea } = {}) {
  clearNativeListeners();

  if (isNative()) {
    const sys = getPlugin("CamapSystem");
    const asset = getPlugin("CamapAssetServer");

    if (sys?.getDeviceProfile) {
      try {
        deviceProfile = await sys.getDeviceProfile();
      } catch {
        deviceProfile = null;
      }
      const root = globalThis.document?.documentElement;
      if (root) {
        root.classList?.add("native-android");
        if (deviceProfile?.lowRam) {
          root.classList?.add("low-ram");
        } else {
          root.classList?.remove("low-ram");
        }
        applySafeArea(deviceProfile);
      }
    }

    if (asset?.getServerInfo) {
      try {
        serverInfo = await asset.getServerInfo();
      } catch {
        serverInfo = null;
      }
    }

    if (sys?.addListener) {
      if (typeof onBack === "function") {
        listenerHandles.push(
          sys.addListener("backButton", () => {
            onBack();
          }),
        );
      }
      listenerHandles.push(
        sys.addListener("safeAreaChanged", (ev) => {
          applySafeArea(ev);
          if (typeof onSafeArea === "function") onSafeArea(ev);
        }),
      );
      if (typeof onAmbientLight === "function") {
        listenerHandles.push(
          sys.addListener("ambientLight", (ev) => {
            onAmbientLight(ev);
          }),
        );
      }
    }

    return {
      isNative: true,
      baseUrl: getAssetBaseUrl(),
      lowRam: Boolean(deviceProfile?.lowRam),
      sdkInt: deviceProfile?.sdkInt ?? null,
      safeTop:
        typeof deviceProfile?.safeTop === "number" && Number.isFinite(deviceProfile.safeTop)
          ? deviceProfile.safeTop
          : 0,
      safeBottom:
        typeof deviceProfile?.safeBottom === "number" && Number.isFinite(deviceProfile.safeBottom)
          ? deviceProfile.safeBottom
          : 0,
      dataUpdatesVersion: serverInfo?.dataUpdatesVersion ?? null,
      deltaPackReady: Boolean(serverInfo?.deltaPackReady),
    };
  }

  ensureVisibilityWakeLockListener();
  return {
    isNative: false,
    baseUrl: getAssetBaseUrl(),
    lowRam: false,
    safeTop: 0,
    safeBottom: 0,
    deltaPackReady: false,
  };
}

/**
 * Returns the base URL for static assets (tiles, glyphs, data JSON).
 * On native, prefers the local CamapAssetServer HTTP Range Server URL.
 */
export function getAssetBaseUrl() {
  if (isNative() && serverInfo?.baseUrl) {
    return String(serverInfo.baseUrl).replace(/\/$/, "");
  }
  if (globalThis.location?.href) {
    try {
      return new URL(".", globalThis.location.href).href.replace(/\/$/, "");
    } catch {
      return "";
    }
  }
  return "";
}

/** Returns cached CamapAssetServer info (or null). */
export function getServerInfo() {
  return serverInfo;
}

// ---------------------------------------------------------------------------
// Navigation / GPS

export async function startNavigation(options = {}) {
  if (isNative()) {
    const nav = getPlugin("CamapNavigation");
    if (nav?.startNavigation) return await nav.startNavigation(options);
  }
  wakeLockRequested = true;
  ensureVisibilityWakeLockListener();
  await acquireWakeLock();
  return { started: true, permissionGranted: true };
}

export async function updateNotification(options) {
  if (isNative()) {
    const nav = getPlugin("CamapNavigation");
    if (nav?.updateNotification) return await nav.updateNotification(options);
  }
}

export async function stopNavigation() {
  if (isNative()) {
    const nav = getPlugin("CamapNavigation");
    if (nav?.stopNavigation) return await nav.stopNavigation();
    return;
  }
  await releaseWakeLock();
}

export async function getCurrentPosition() {
  if (isNative()) {
    const nav = getPlugin("CamapNavigation");
    if (nav?.getCurrentPosition) return await nav.getCurrentPosition();
  }
  const geo = globalThis.navigator?.geolocation;
  if (!geo?.getCurrentPosition) {
    throw Object.assign(new Error("Máy này không định vị được."), { code: "UNSUPPORTED" });
  }
  return new Promise((resolve, reject) => {
    geo.getCurrentPosition(
      (pos) => resolve(normalizeGeoPosition(pos)),
      (err) => reject(err),
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
    );
  });
}

export function watchPosition(onPos, onErr) {
  if (isNative()) {
    const nav = getPlugin("CamapNavigation");
    if (nav?.addListener) {
      let active = true;
      const locHandle = Promise.resolve(
        nav.addListener("location", (ev) => {
          if (active && typeof onPos === "function") onPos(ev);
        }),
      );
      const errHandle = Promise.resolve(
        nav.addListener("locationError", (err) => {
          if (active && typeof onErr === "function") onErr(err);
        }),
      );
      return async () => {
        active = false;
        const handles = await Promise.allSettled([locHandle, errHandle]);
        for (const h of handles) {
          if (h.status === "fulfilled") {
            try { await h.value?.remove?.(); } catch { /* ignore */ }
          }
        }
      };
    }
  }

  const geo = globalThis.navigator?.geolocation;
  if (!geo?.watchPosition) {
    if (typeof onErr === "function") onErr({ code: 0, message: "Máy này không định vị được." });
    return () => {};
  }
  const watchId = geo.watchPosition(
    (pos) => { if (typeof onPos === "function") onPos(normalizeGeoPosition(pos)); },
    (err) => { if (typeof onErr === "function") onErr(err); },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 },
  );
  return () => {
    try { geo.clearWatch(watchId); } catch { /* ignore */ }
  };
}

export async function setKeepAwake(enabled) {
  const on = Boolean(enabled);
  if (isNative()) {
    const nav = getPlugin("CamapNavigation");
    if (nav?.setKeepAwake) return await nav.setKeepAwake({ enabled: on });
    return;
  }
  if (on) {
    wakeLockRequested = true;
    ensureVisibilityWakeLockListener();
    await acquireWakeLock();
  } else {
    await releaseWakeLock();
  }
}

// ---------------------------------------------------------------------------
// TTS

export async function isVietnameseTtsAvailable() {
  if (isNative()) {
    const tts = getPlugin("CamapTts");
    if (tts?.isVietnameseAvailable) return await tts.isVietnameseAvailable();
    return { available: false, engine: null };
  }
  const synth = globalThis.speechSynthesis;
  if (!synth?.getVoices) return { available: false, engine: null };
  const voices = synth.getVoices() || [];
  const vi =
    voices.find((v) => VI_VOICE_RE.test(v?.lang || "") && v.localService) ||
    voices.find((v) => VI_VOICE_RE.test(v?.lang || "")) ||
    null;
  return { available: Boolean(vi), engine: vi ? `${vi.name} (${vi.lang})` : null };
}

export async function speak(text, { urgent = false, rate = 1 } = {}) {
  if (!text) return { spoken: false };
  if (isNative()) {
    const tts = getPlugin("CamapTts");
    if (tts?.speak) return await tts.speak({ text: String(text), urgent: Boolean(urgent), rate });
    return { spoken: false };
  }
  const synth = globalThis.speechSynthesis;
  const Utter = globalThis.SpeechSynthesisUtterance;
  if (!synth || !Utter) return { spoken: false };
  try {
    if (urgent) synth.cancel();
    const u = new Utter(String(text));
    const voices = synth.getVoices?.() || [];
    const vi =
      voices.find((v) => VI_VOICE_RE.test(v?.lang || "") && v.localService) ||
      voices.find((v) => VI_VOICE_RE.test(v?.lang || "")) ||
      null;
    if (!vi) return { spoken: false };
    u.lang = vi.lang || "vi-VN";
    u.voice = vi;
    u.rate = Number.isFinite(rate) ? rate : 1;
    synth.speak(u);
    return { spoken: true };
  } catch {
    return { spoken: false };
  }
}

export async function stopSpeaking() {
  if (isNative()) {
    const tts = getPlugin("CamapTts");
    if (tts?.stop) return await tts.stop();
    return;
  }
  try { globalThis.speechSynthesis?.cancel?.(); } catch { /* ignore */ }
}

export async function openInstallVoiceData() {
  if (isNative()) {
    const tts = getPlugin("CamapTts");
    if (tts?.openInstallVoiceData) return await tts.openInstallVoiceData();
  }
}

// ---------------------------------------------------------------------------
// Asset Server / Offline Packages

export async function triggerDataSync() {
  if (isNative()) {
    const asset = getPlugin("CamapAssetServer");
    if (asset?.triggerDataSync) return await asset.triggerDataSync();
  }
  return { triggered: false, updated: false };
}

export async function getOfflinePackagesStatus() {
  if (isNative()) {
    const asset = getPlugin("CamapAssetServer");
    if (asset?.getOfflinePackagesStatus) return await asset.getOfflinePackagesStatus();
  }
  return null;
}

export async function downloadTilePackage(options) {
  if (isNative()) {
    const asset = getPlugin("CamapAssetServer");
    if (asset?.downloadTilePackage) return await asset.downloadTilePackage(options);
  }
  return null;
}

export async function deleteTilePackage(options) {
  if (isNative()) {
    const asset = getPlugin("CamapAssetServer");
    if (asset?.deleteTilePackage) return await asset.deleteTilePackage(options);
  }
  return null;
}

// ---------------------------------------------------------------------------
// System

export async function haptic(pattern = "click") {
  if (isNative()) {
    const sys = getPlugin("CamapSystem");
    if (sys?.haptic) return await sys.haptic({ pattern });
    return;
  }
  const vibrate = globalThis.navigator?.vibrate;
  if (typeof vibrate === "function") {
    const ms = HAPTIC_PATTERNS[pattern] ?? HAPTIC_PATTERNS.click;
    try { vibrate.call(globalThis.navigator, ms); } catch { /* ignore */ }
  }
}

export async function startLightSensor() {
  if (isNative()) {
    const sys = getPlugin("CamapSystem");
    if (sys?.startLightSensor) return await sys.startLightSensor();
  }
}

export async function stopLightSensor() {
  if (isNative()) {
    const sys = getPlugin("CamapSystem");
    if (sys?.stopLightSensor) return await sys.stopLightSensor();
  }
}

export async function minimizeApp() {
  if (isNative()) {
    const sys = getPlugin("CamapSystem");
    if (sys?.minimizeApp) return await sys.minimizeApp();
  }
}

export async function setStatusBarStyle(dark) {
  if (isNative()) {
    const sys = getPlugin("CamapSystem");
    if (sys?.setStatusBarStyle) {
      try {
        await sys.setStatusBarStyle({ dark: Boolean(dark) });
      } catch {
        // Ignore on older shells
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Testing helper

export function _resetForTests() {
  serverInfo = null;
  deviceProfile = null;
  wakeLockSentinel = null;
  wakeLockRequested = false;
  clearNativeListeners();
  if (visibilityBound && visibilityHandler && globalThis.document?.removeEventListener) {
    globalThis.document.removeEventListener("visibilitychange", visibilityHandler);
  }
  visibilityBound = false;
  visibilityHandler = null;
}
