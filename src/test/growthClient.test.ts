import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GrowthPayload } from "@/lib/growth";

const host = vi.hoisted(() => vi.fn(() => true));
vi.mock("@/lib/publicUrl", () => ({ isCanonicalHost: host }));
const send = vi.fn(async (_payload: GrowthPayload) => {});
const events = () => send.mock.calls.map(([event]) => event);
const member = { send, status: "member", account: "private-account", method: "google" } as const;
const guest = { send, status: "guest" } as const;
const load = () => import("@/lib/growth");

beforeEach(() => {
  vi.resetModules();
  host.mockReturnValue(true);
  sessionStorage.clear();
  send.mockClear();
  history.replaceState({}, "", "/");
  vi.stubEnv("VITE_GROWTH_ENABLED", "true");
  localStorage.setItem("relex.growth.choice.2026-12-31", "allow");
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
});

describe("first party growth client", () => {
  it.each(["disabled", "preview", "DNT", "GPC"])("performs no tracking or visit storage when %s", async mode => {
    if (mode === "disabled") vi.stubEnv("VITE_GROWTH_ENABLED", "false");
    else if (mode === "preview") host.mockReturnValue(false);
    else vi.stubGlobal("navigator", mode === "DNT" ? { doNotTrack: "1" } : { globalPrivacyControl: true });
    const g = await load();
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view");
    g.setGrowthContext(member);
    expect(g.newGrowthAction()).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps only first-touch categories across an OAuth reload, never identifiers, input or tokens", async () => {
    history.replaceState({}, "", "/?utm_source=whatsapp_faculty&ref=private-token");
    vi.stubGlobal("innerWidth", 390);
    let g = await load();
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view");
    g.trackGrowth("landing_view");
    g.trackGrowth("submit");
    const record = JSON.parse(sessionStorage.getItem(sessionStorage.key(0)!)!);
    expect(Object.keys(record).sort()).toEqual(["channel", "device", "id", "last", "started"]);
    expect(record).toMatchObject({ channel: "whatsapp_faculty", device: "mobile" });
    vi.resetModules();
    history.replaceState({}, "", "/auth-redirect?code=private-token");
    g = await load();
    g.setGrowthContext(member);
    const action = g.newGrowthAction();
    expect(action).toMatch(/^[a-f0-9-]{36}$/);
    g.trackGrowth("submit", { action, origin: "own", text: "private-quote" } as { action: string });
    expect(events().map(e => e._event)).toEqual(["landing_view", "session_ready", "submit"]);
    expect(events()[2]).toEqual({
      _session: record.id, _channel: "whatsapp_faculty", _device: "mobile",
      _action: action, _origin: "own", _event: "submit", _method: "google",
    });
    expect(JSON.stringify(events())).not.toContain("private");
    expect(sessionStorage.length).toBe(0);
  });

  it("holds app events until role resolution, discards excluded sessions and rotates accounts", async () => {
    const g = await load();
    g.setGrowthContext({ status: "loading", send });
    g.trackGrowth("app_ready");
    g.setGrowthContext({ status: "excluded", send });
    g.trackGrowth("demo_view");
    expect(send).not.toHaveBeenCalled();
    g.setGrowthContext({ status: "loading", send });
    g.trackGrowth("quota_ready");
    g.setGrowthContext(member);
    g.setGrowthContext(member);
    g.setGrowthContext({ ...member, account: "another" });
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view");
    expect(events().map(e => e._event)).toEqual(["session_ready", "quota_ready", "session_ready", "landing_view"]);
    expect(new Set(events().map(e => e._session)).size).toBe(3);
  });

  it("only suppresses an existing guest visit on administrator login", async () => {
    const g = await load();
    const exclude = { status: "excluded", suppressGuest: true, account: "admin", send } as const;
    g.setGrowthContext(exclude);
    expect(send).not.toHaveBeenCalled();
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view");
    g.setGrowthContext(exclude);
    g.setGrowthContext(exclude);
    g.trackGrowth("quota_ready");
    expect(events()[1]).toMatchObject({ _event: "session_ready", _session: events()[0]._session });
    expect(send).toHaveBeenCalledTimes(2);
    expect(sessionStorage.length).toBe(0);
  });

  it("rotates after inactivity and rejects arbitrary strings from storage or tracking calls", async () => {
    vi.useFakeTimers();
    const g = await load();
    history.replaceState({}, "", "/?utm_source=private@host");
    sessionStorage.setItem("relex.growth.visit.v1", JSON.stringify({ id: "private", channel: "private" }));
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view", { action: "private", method: "private", origin: "private" } as never);
    g.trackGrowth("private" as never);
    vi.advanceTimersByTime(30 * 60_000);
    g.trackGrowth("landing_view");
    expect(events()[0]).toMatchObject({ _channel: "other", _action: null, _origin: "unknown", _method: "unknown" });
    expect(events()[0]._session).not.toBe(events()[1]._session);
    expect(JSON.stringify(events())).not.toContain("private");
  });

  it("degrades to memory on blocked storage and tolerates broken transport or UUID support", async () => {
    const g = await load();
    for (const method of ["getItem", "setItem", "removeItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw Error("blocked"); });
    }
    const { chooseGrowth } = await import("@/lib/growthPreference");
    expect(g.growthEnabled()).toBe(false);
    chooseGrowth("allow");
    send.mockRejectedValueOnce(new Error("network unavailable"));
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view");
    g.trackGrowth("signup_view");
    expect(events()[1]._session).toBe(events()[0]._session);
    g.setGrowthContext(member);
    vi.stubGlobal("crypto", {});
    expect(g.newGrowthAction()).toBeUndefined();
    expect(() => g.trackGrowth("checkout_start")).not.toThrow();
  });

  it.each([["https://www.linkedin.com/feed/", "linkedin"], ["https://www.google.co.il/", "search"],
    ["https://linkedin.com.example.org/", "other"], ["", "direct"]])("classifies referrer %s locally", async (referrer, value) => {
    vi.spyOn(document, "referrer", "get").mockReturnValue(referrer);
    const g = await load();
    g.setGrowthContext(guest);
    g.trackGrowth("landing_view");
    expect(events()[0]._channel).toBe(value);
  });
});
