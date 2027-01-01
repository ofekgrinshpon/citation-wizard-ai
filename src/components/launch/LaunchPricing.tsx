import { useId } from "react";
import { CITATION_CHECKOUT_UNAVAILABLE, CITATION_OFFERS, CITATION_UNIT_DISCLOSURE } from "@/lib/citationOffers";
import { Button } from "@/components/ui/button";

export function LaunchPricing({ enabled = false, onSignIn }: { enabled?: boolean | null; onSignIn?: () => void } = {}) {
  const unavailableNoteId = useId();
  return (
    <div className="space-y-6">
      <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/20 bg-primary/5 px-4 py-3 text-sm font-semibold" dir="rtl">
        <span>5 אזכורים ראשונים בחינם</span>
        <span className="whitespace-nowrap rounded-full bg-primary/10 px-3 py-1 text-primary">0 ₪</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 max-w-3xl mx-auto">
        {CITATION_OFFERS.map(offer => (
          <article key={offer.id} className="rounded-2xl border border-border bg-card p-6 flex flex-col gap-4">
            <h3 className="text-lg font-bold">{offer.label}</h3>
            <p className="text-3xl font-bold">{offer.priceLabel}</p>
            <p className="text-primary font-semibold">{offer.allowanceLabel}</p>
            <p className="text-sm text-muted-foreground">אזכור מהיר, ביבליוגרפיה ובדיקת הערות שוליים בקובצי Word נתמכים.</p>
            <p className="text-sm">תשלום חד־פעמי, ללא מנוי וללא חידוש אוטומטי.</p>
            <Button
              type="button"
              disabled={!enabled || !onSignIn}
              aria-busy={enabled === null}
              aria-describedby={enabled === false ? unavailableNoteId : undefined}
              className="mt-auto h-auto min-h-10 w-full whitespace-normal bg-[image:var(--gradient-primary)] text-[19px] font-bold leading-6 hover:shadow-md"
              onClick={onSignIn}
            >
              כניסה לרכישה
            </Button>
          </article>
        ))}
      </div>
      <div className="max-w-2xl mx-auto text-center text-sm text-muted-foreground space-y-2">
        <p>{CITATION_UNIT_DISCLOSURE}</p>
        {enabled === false && <p id={unavailableNoteId} role="note">{CITATION_CHECKOUT_UNAVAILABLE}</p>}
      </div>
    </div>
  );
}
