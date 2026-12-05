import { lookupOfficialIsraeliLaw } from "../supabase/functions/_shared/israeliLaw/officialLookup.ts";
import { resolveIsraeliPrimaryLaw } from "../supabase/functions/_shared/israeliLaw/resolver.ts";
for (const [raw, issue, page] of [
  ["חוק העונשין, התשל״ז-1977, פרסום מקורי", 864, 226],
  ["חוק החוזים (חלק כללי), התשל״ג-1973, פרסום מקורי", 694, 118],
  ["חוק העונשין (תיקון מס׳ 137), התשע״ט-2019, פרסום מקורי", 2779, 230],
] as const) {
  const first = resolveIsraeliPrimaryLaw(raw);
  if (!first?.lookupTarget) throw new Error("Test must leave the seven-record snapshot: " + raw);
  const records = await lookupOfficialIsraeliLaw(first.lookupTarget);
  const done = resolveIsraeliPrimaryLaw(raw, records);
  if (!done?.publicationVerified || done.publication?.issue !== issue || done.publication.firstPage !== page) {
    throw new Error(JSON.stringify({raw, done, records}));
  }
  console.log(JSON.stringify({raw, publication:done.publication}));
}
