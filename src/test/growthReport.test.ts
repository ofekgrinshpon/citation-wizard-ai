import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGrowthReport } from "@/lib/growthReport";

const { rpc, abortSignal } = vi.hoisted(() => ({ rpc: vi.fn(), abortSignal: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
const filters = { days: 30, device: "mobile", channel: "whatsapp_faculty" } as const;
const report = {
  since: "2026-12-11T19:26:47.268198+00:00", asOf: "2026-12-31T19:26:47Z",
  reach: { landing: 55, demo: 9, signupView: 30, signupStart: 15, signupSent: 10, signupError: 0 },
  funnel: { accounts: 10, verified: 9, ready: 7, submitted: 6, result: 5, copied: 4 },
  activation: { eligible: 8, copied24h: 3, medianSeconds: 0 },
  signals: { examples: 5, inputStarted: 6, quotaReady: 7, errors: 1, copyFailed: 1, partial: 2 },
  retention: [7, 14, 30].map(days => ({ days, eligible: 0, returned: 0 })),
  commerce: { packView: 3, checkout: 2, orders: 2, redirected: 2, errors: 0, paid: 1, revenue: 39 },
  channels: [{ channel: "whatsapp_faculty", accounts: 10, copied: 4, paid: 1 }],
  methods: [{ method: "google", accounts: 10, copied: 4 }],
};

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
describe("growth report client", () => {
  it("passes typed filters to the admin RPC and returns only known aggregate fields", async () => {
    rpc.mockReturnValue({ abortSignal });
    abortSignal.mockResolvedValue({ data: { ...report, extra: "unexpected" } });
    expect(await fetchGrowthReport(filters)).toEqual(report);
    expect(rpc).toHaveBeenCalledWith("admin_growth_report", { _days: 30, _device: "mobile", _channel: "whatsapp_faculty" });
  });
  it.each([null, {}, { ...report, retention: [] }, { ...report, funnel: { ...report.funnel, copied: 8 } }])(
    "rejects incomplete or impossible reports", async data => {
      rpc.mockReturnValue({ abortSignal });
      abortSignal.mockResolvedValue({ data });
      await expect(fetchGrowthReport(filters)).rejects.toThrow("growth_invalid");
    });
  it.each([["growth_disabled", "growth_disabled"], ["private DB message", "growth_unavailable"]])(
    "distinguishes disabled collection from generic failures", async (message, expected) => {
      rpc.mockReturnValue({ abortSignal });
      abortSignal.mockResolvedValue({ error: { message } });
      await expect(fetchGrowthReport(filters)).rejects.toThrow(expected);
    });
  it("aborts hung requests", async () => {
    vi.useFakeTimers();
    rpc.mockReturnValue({ abortSignal });
    abortSignal.mockReturnValue(new Promise(() => {}));
    const result = expect(fetchGrowthReport(filters)).rejects.toThrow("Timeout");
    await vi.advanceTimersByTimeAsync(12_000);
    await result;
    expect(abortSignal.mock.calls[0][0].aborted).toBe(true);
  });
});
