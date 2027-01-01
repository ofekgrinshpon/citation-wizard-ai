/** Selected ONE-TIME citation passes, NOT active account plans or payment product IDs.
 * Prices, currency and source counts come from the shared server catalogue.
 * The server controls checkout availability and verifies payment before activation.
 */
import { CITATION_PASS_OFFERS, type CitationPassOfferId } from "../../supabase/functions/_shared/citationPassOffers.ts";

const PRESENTATION: Record<CitationPassOfferId, { label: string; termLabel: string }> = {
  citation_week_pass_v1: { label: 'אזכורים — 7 ימים', termLabel: 'ל־7 ימים' },
  citation_month_pass_v1: { label: 'אזכורים — חודש', termLabel: 'לחודש קלנדרי אחד' },
  citation_pro_v1: { label: 'חבילת פרו', termLabel: '' },
  citation_master_v1: { label: 'חבילת מאסטר', termLabel: '' },
};

export const ALL_CITATION_OFFERS = CITATION_PASS_OFFERS.map(offer => ({
  ...offer,
  label: PRESENTATION[offer.id].label,
  priceLabel: `₪${offer.priceIls} בתשלום חד־פעמי`,
  allowanceLabel: `${offer.sourceCount} מקורות${PRESENTATION[offer.id].termLabel ? " " + PRESENTATION[offer.id].termLabel : ""}`,
}));
export const CITATION_OFFERS = ALL_CITATION_OFFERS.filter(offer => offer.term.unit === "unlimited");
export type CitationOfferId = CitationPassOfferId;
export const CITATION_CHECKOUT_UNAVAILABLE = 'לא ניתן להתחיל רכישה כרגע. אפשר לרענן את העמוד ולנסות שוב.';
export const CITATION_UNIT_DISCLOSURE = 'המכסה נספרת לפי מקור שנשלח לבדיקה, ולא לפי מסמך. הורדה או הטמעה חוזרת של תוצאה קיימת אינן צורכות מקור נוסף. תוצאה מקומית או שמורה שאינה מחייבת בדיקה חדשה אינה צורכת יחידה.';
