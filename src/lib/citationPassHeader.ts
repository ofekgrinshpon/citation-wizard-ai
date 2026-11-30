import { findCitationPassOffer } from "../../supabase/functions/_shared/citationPassOffers";
import type { CitationPassStatus } from "@/lib/citationPassClient";

/** Remaining sources on one pass, recovered exactly from the server's 4-decimal used ratio and the catalogue size. */
export function passSourcesRemaining(pass: CitationPassStatus): number {
  const total = findCitationPassOffer(pass.offerId)?.sourceCount ?? 0;
  return Math.max(0, total - Math.round(pass.usedRatio * total));
}

/** Settled passes within their purchased term, or settled no-expiry passes. */
export function unexpiredSettledCitationPasses(passes: CitationPassStatus[], now = Date.now()) {
  return passes.filter(p => (p.status === "active" || p.status === "exhausted") &&
    (p.expiresAt !== null ? Date.parse(p.expiresAt) > now : findCitationPassOffer(p.offerId)?.term.unit === "unlimited"));
}

export type ActiveCitationPackBadge = "Pro" | "Master";
/** Only an active, date-free purchase qualifies for a badge. */
export function activeCitationPackBadges(passes: CitationPassStatus[]): ActiveCitationPackBadge[] {
  return (["Master", "Pro"] as const).filter(label => passes.some(p =>
    p.offerId === (label === "Master" ? "citation_master_v1" : "citation_pro_v1") &&
    p.status === "active" && p.expiresAt === null && passSourcesRemaining(p) > 0));
}

export function sidebarCitationPassLabel(passes: CitationPassStatus[], now = Date.now()): string | null {
  const settled = unexpiredSettledCitationPasses(passes, now);
  const active = settled.filter(p => p.status === "active");
  if (active.length > 1) return `${active.length} חבילות אזכורים פעילות`;
  const single = active[0] ?? settled[0];
  if (!single) return null;
  if (active.length === 0 && settled.length > 1) return "מכסת החבילות נוצלה";
  const label = { citation_week_pass_v1: "חבילה שבועית", citation_month_pass_v1: "חבילה חודשית",
    citation_pro_v1: "חבילת פרו", citation_master_v1: "חבילת מאסטר" }[single.offerId];
  return active.length ? `${label} פעילה` : `${label} · המכסה נוצלה`;
}

/**
 * Header summary following the server quota rule: while any settled pass is unexpired,
 * new sources draw from paid passes only (earliest expiry first) and never fall back to
 * the account's remaining free + referral sources (pooled into the count). Returns null when no paid pass applies.
 */
export function activePassSummary(passes: CitationPassStatus[], now = Date.now(), freeRemaining = 0): { remaining: number } | null {
  const live = unexpiredSettledCitationPasses(passes, now);
  if (live.length === 0) return null;
  const remaining = live.filter(p => p.status === "active").reduce((sum, p) => sum + passSourcesRemaining(p), 0);
  // Pooled: once passes are used up, the server draws from the free + referral allowance.
  return { remaining: remaining + Math.max(0, freeRemaining) };
}
