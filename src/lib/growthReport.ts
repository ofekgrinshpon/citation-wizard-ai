import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import { supabaseWithTimeout } from "@/lib/queryTimeout";

const channel = z.enum(["whatsapp_faculty", "whatsapp", "linkedin", "search", "direct", "other", "unknown"]);
export type GrowthChannel = z.infer<typeof channel>;
export type GrowthDevice = "mobile" | "desktop" | "tablet" | "unknown";
export type GrowthFilters = { days: 7 | 14 | 30 | 60; device: GrowthDevice | "all"; channel: GrowthChannel | "all" };

const count = z.number().int().nonnegative();
const date = z.string().datetime({ offset: true });
const period = (days: 7 | 14 | 30) => z.object({ days: z.literal(days), eligible: count, returned: count })
  .refine(row => row.returned <= row.eligible);

const summary = z.object({
  since: date, asOf: date,
  reach: z.object({ landing: count, demo: count, signupView: count, signupStart: count, signupSent: count, signupError: count }),
  funnel: z.object({ accounts: count, verified: count, ready: count, submitted: count, result: count, copied: count }),
  activation: z.object({ eligible: count, copied24h: count, medianSeconds: count.nullable() }),
  signals: z.object({ examples: count, inputStarted: count, quotaReady: count, errors: count, copyFailed: count, partial: count }),
  retention: z.array(z.union([period(7), period(14), period(30)])).length(3),
  commerce: z.object({
    packView: count, checkout: count, orders: count, redirected: count, errors: count,
    paid: count, revenue: z.number().finite().nonnegative(),
  }),
  channels: z.array(z.object({ channel, accounts: count, copied: count, paid: count })),
  methods: z.array(z.object({ method: z.enum(["email", "google", "unknown"]), accounts: count, copied: count })),
}).refine(({ funnel: f, activation: a, retention, since, asOf }) =>
  f.accounts >= f.verified && f.verified >= f.ready && f.ready >= f.submitted && f.submitted >= f.result &&
  f.result >= f.copied && a.eligible <= f.accounts && a.copied24h <= Math.min(a.eligible, f.copied) &&
  retention.every((row, i) => row.days === [7, 14, 30][i]) && Date.parse(since) <= Date.parse(asOf));

// This app disables strictNullChecks. Restore required keys in inferred objects.
type RequiredFields<T> = T extends (infer E)[] ? RequiredFields<E>[] : T extends object ? {
  [P in keyof T]-?: RequiredFields<T[P]>
} : T;
export type GrowthReport = RequiredFields<z.infer<typeof summary>>;

export async function fetchGrowthReport(filters: GrowthFilters): Promise<GrowthReport> {
  const controller = new AbortController();
  try {
    const query = supabase.rpc("admin_growth_report", {
      _days: filters.days, _device: filters.device, _channel: filters.channel,
    }).abortSignal(controller.signal);
    const { data, error } = await supabaseWithTimeout(query, 12_000, "growth report");
    if (error) throw new Error(error.message === "growth_disabled" ? "growth_disabled" : "growth_unavailable");
    const parsed = summary.safeParse(data);
    if (!parsed.success) throw new Error("growth_invalid");
    return parsed.data as GrowthReport;
  } finally { controller.abort(); }
}
