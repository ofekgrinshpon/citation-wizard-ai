import type { GrowthChannel, GrowthDevice } from "./growthReport";

const events = [
  "landing_view", "demo_view", "signup_view", "signup_start", "signup_sent", "signup_error", "pack_view",
  "session_ready", "app_ready", "quota_ready", "example_selected", "input_started",
  "submit", "result_ready", "result_partial", "copy_ok", "copy_failed", "citation_error",
  "checkout_start", "redirect_sent", "checkout_error",
] as const;
type EventName = typeof events[number];
type Method = "email" | "google" | "unknown";
type Fields = { origin?: "example" | "own" | "unknown"; action?: string; method?: Method };
export type GrowthPayload = {
  _event: EventName; _session: string; _device: GrowthDevice; _channel: GrowthChannel;
  _method: Method; _origin: Fields["origin"]; _action: string | null;
};
type Context = {
  status: "loading" | "guest" | "member" | "excluded";
  account?: string;
  suppressGuest?: boolean;
  method?: Method;
  send: (payload: GrowthPayload) => Promise<void>;
};
type Visit = { id: string; channel: GrowthChannel; device: GrowthDevice; started: number; last: number };
const key = "relex.growth.visit.v1";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const channels = ["whatsapp_faculty", "whatsapp", "linkedin", "search", "other", "direct", "unknown"];
let context: Context | undefined;
let visit: Visit | undefined;
let previousAccount: string | undefined;
const sent = new Set<string>();
const pending: [EventName, Fields][] = [];

export function growthEnabled() {
  try {
    return import.meta.env.VITE_GROWTH_ENABLED === "true" && typeof window !== "undefined" &&
      navigator.doNotTrack !== "1" && !(navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl;
  } catch { return false; }
}

function channel(): GrowthChannel {
  // Only classify inbound traffic on public entry points. Auth callbacks in
  // another tab must not assign the email provider as the acquisition channel.
  if (location.pathname !== "/" && location.pathname !== "/auth") return "unknown";
  const source = new URLSearchParams(location.search).get("utm_source")?.toLowerCase().trim();
  if (source === "whatsapp_faculty" || source === "linkedin" || source === "whatsapp") return source;
  if (source) return ["google", "bing", "search"].includes(source) ? "search" : "other";
  if (!document.referrer) return "direct";
  const host = new URL(document.referrer).hostname;
  if (host === location.hostname) return "unknown";
  if (/(^|\.)(linkedin\.com|lnkd\.in)$/.test(host)) return "linkedin";
  if (/(^|\.)(whatsapp\.com|wa\.me)$/.test(host)) return "whatsapp";
  if (/^(www\.)?(google\.(com|co\.il)|bing\.com|duckduckgo\.com)$/.test(host)) return "search";
  return "other";
}

function device(): GrowthDevice {
  return !window.innerWidth ? "unknown" : window.innerWidth < 768 ? "mobile" :
    window.innerWidth < 1024 ? "tablet" : "desktop";
}

function restore(): Visit | undefined {
  try {
    const { id, started, last, device, channel } = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (typeof id === "string" && uuid.test(id) && Number.isFinite(last) && Number.isFinite(started) &&
        channels.includes(channel) && ["mobile", "desktop", "tablet", "unknown"].includes(device)) {
      return { id, started, last, device, channel };
    }
  } catch { /* Session storage is optional. */ }
}

function clearVisit() {
  visit = undefined;
  sent.clear();
  try { sessionStorage.removeItem(key); } catch { /* No persistent fallback. */ }
}

function currentVisit() {
  const now = Date.now();
  visit ??= restore();
  if (!visit || visit.started > visit.last || visit.last > now ||
      now - visit.last >= 30 * 60_000 || now - visit.started >= 24 * 3600_000) {
    sent.clear();
    visit = { id: crypto.randomUUID(), device: device(), channel: channel(), started: now, last: now };
  }
  visit.last = now;
  // Only anonymous visits survive an OAuth round trip. Never persist account identity.
  try {
    if (context?.status === "guest") sessionStorage.setItem(key, JSON.stringify(visit));
    else sessionStorage.removeItem(key);
  } catch { /* In-memory only. */ }
  return visit;
}

export function setGrowthContext(next: Context) {
  if (!growthEnabled()) return;
  try {
    context = next;
    if (next.status === "loading") return;
    if (next.status === "excluded" || (previousAccount && previousAccount !== next.account)) {
      // If an anonymous tab turns out to belong to an admin/tester, let
      // the server suppress that visit. Never mint a session for this.
      const guest = next.suppressGuest && !previousAccount && (visit ?? restore());
      pending.length = 0;
      clearVisit();
      if (guest) void next.send({
        _event: "session_ready", _session: guest.id, _device: guest.device, _channel: guest.channel,
        _method: "unknown", _origin: "unknown", _action: null,
      }).catch(() => { /* Best effort. */ });
    }
    previousAccount = next.account;
    if (next.status === "excluded") return;
    if (next.status === "member") trackGrowth("session_ready");
    for (const [event, fields] of pending.splice(0)) trackGrowth(event, fields);
  } catch { /* Never block routing or auth. */ }
}

export function newGrowthAction(): string | undefined {
  try {
    if (growthEnabled() && context && context.status !== "excluded" && context.status !== "guest") return crypto.randomUUID();
  } catch { /* No weak or identifying fallback. */ }
}

// Never await analytics from the product. The backend authenticates the caller,
// timestamps and deduplicates events. Reconstruct the allowlisted payload here.
export function trackGrowth(event: EventName, fields: Fields = {}): void {
  try {
    if (!growthEnabled() || !context || context.status === "excluded" || !events.includes(event)) return;
    if (context.status === "loading") {
      if (pending.length < 16) pending.push([event, fields]);
      return;
    }
    if (context.status === "guest" && !["landing_view", "demo_view", "pack_view"].includes(event) && !event.startsWith("signup_")) return;
    const { id, device, channel } = currentVisit();
    const action = typeof fields.action === "string" && uuid.test(fields.action) ? fields.action : null;
    const method = fields.method ?? context.method;
    const marker = context.status + event;
    if (!action && sent.has(marker)) return;
    if (!action) sent.add(marker);
    void context.send({
      _event: event, _session: id, _device: device, _channel: channel,
      _method: method === "email" || method === "google" ? method : "unknown",
      _origin: fields.origin === "own" || fields.origin === "example" ? fields.origin : "unknown",
      _action: action,
    }).catch(() => { /* Best effort, no logging, retries or persistent queue. */ });
  } catch { /* A missing browser API or a failed write must not affect the product. */ }
}
