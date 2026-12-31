import { useSyncExternalStore } from "react";
import { isCanonicalHost } from "./publicUrl";

// Only the browser's choice, never a user/visit identifier. Invalidate it if
// the purposes or the scope of this measurement change.
const key = "relex.growth.choice.2026-12-31";
const changed = "relex:growth-choice";
type Choice = "allow" | "deny";
let memoryOnly: Choice | undefined;

export function growthPreference(): Choice | "unset" | "blocked" | "off" {
  try {
    if (import.meta.env.VITE_GROWTH_ENABLED !== "true" || !isCanonicalHost()) return "off";
    if (navigator.doNotTrack === "1" || (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl) {
      return "blocked";
    }
  } catch { return "off"; }
  if (memoryOnly) return memoryOnly;
  try {
    const value = localStorage.getItem(key);
    if (value === "allow" || value === "deny") return value;
  } catch { /* Without storage, only an explicit choice in this page counts. */ }
  return "unset";
}

export function chooseGrowth(value: Choice) {
  const state = growthPreference();
  if (state === "off" || (state === "blocked" && value === "allow")) return;
  try {
    localStorage.setItem(key, value);
    memoryOnly = undefined;
  } catch {
    memoryOnly = value;
    if (value === "deny") {
      try { localStorage.removeItem(key); } catch { /* Storage disabled. */ }
    }
  }
  window.dispatchEvent(new Event(changed));
}

function subscribe(update: () => void) {
  const sync = (e: StorageEvent) => {
    if (e.key !== null && e.key !== key) return;
    memoryOnly = undefined;
    update();
  };
  window.addEventListener(changed, update);
  window.addEventListener("storage", sync);
  window.addEventListener("pageshow", update);
  return () => {
    window.removeEventListener(changed, update);
    window.removeEventListener("storage", sync);
    window.removeEventListener("pageshow", update);
  };
}

export function useGrowthPreference() {
  return useSyncExternalStore(subscribe, growthPreference, () => "off" as const);
}
