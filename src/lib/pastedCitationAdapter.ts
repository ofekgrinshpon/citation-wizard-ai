import { parseUsReporterLocator } from "../../supabase/functions/_shared/citationPure/usReporterLocator.ts";
import { buildPastedCitation, pastedCitationWarning, citationSourceKind, citationBindingText, type CitationManualChoice, type PastedCitationContract } from "../../supabase/functions/_shared/pastedCitation";
import { detectForeignSource, renderForeignDetection } from "@/data/bluebook";
import { escapeCitationLiteral } from "@/lib/citationSegments";
import type { SourceType } from "@/data/abbreviations";
import { isPlannedJurisdiction, rulepackJurisdictionFromId, rulepackLookupEligible } from "../../supabase/functions/_shared/citationPure/rulepack.ts";
import { parseCountryLocal, renderCountryLocal } from "../../supabase/functions/_shared/citationPure/countryLocal.ts";
import { planContinentalLookup, planCountryLookup, planScottishLookup, planSingaporeLookup, planNzscLookup, planIescLookup } from "../../supabase/functions/_shared/citationPure/countryLookup.ts";
export const COUNTRY_FORM_CONFLICT_WARNING = "צורת האזכור משמשת גם במדינה אחרת (למשל SCC של הודו) ואינה תואמת למדינה שנבחרה; הקלט נשמר ללא חיפוש.";
export function citationManualChoice(type?: SourceType, jurisdictionId?: string, subjurisdiction?: string): CitationManualChoice | null {
  if (!type && !jurisdictionId) return null;
  // Shared rulepack mapping: AU/CA/FR keep their own code (planned/disabled), never US/IL/UNKNOWN.
  const jurisdiction = jurisdictionId ? (rulepackJurisdictionFromId(jurisdictionId) ?? "UNKNOWN") : type === "foreign_case_us" || type === "foreign_statute_us" ? "US"
    : type === "foreign_statute_uk" ? "UK" : type?.startsWith("case_law_") ? "IL" : "UNKNOWN";
  return { jurisdiction, sourceType: type, foreign: type?.startsWith("foreign"), ...(jurisdictionId ? { jurisdictionId } : {}), ...(subjurisdiction ? { subjurisdiction } : {}) };
}
export function preparePastedCitation(raw: string, manual: CitationManualChoice | null = null) {
  const country = parseCountryLocal(raw, manual);
  const detection = country ? null : detectForeignSource(raw);
  const contract = buildPastedCitation(raw, manual, detection ? { kind: detection.kind, fields: detection.fields as Record<string, unknown> } : undefined);
  if (manual?.subjurisdiction && !["t2:united-kingdom/england-and-wales"].includes(manual.subjurisdiction) && contract.jurisdiction === "UK") {
    contract.route = "preserve"; contract.formatter = "unsupported"; contract.unsupported.push("subjurisdiction_formatter_not_supported");
  }
  const preserved = () => ({ citation: escapeCitationLiteral(raw), reply: `${escapeCitationLiteral(raw)}\n⚠️ ${pastedCitationWarning(contract)}`, warningMsg: pastedCitationWarning(contract) });
  // Bounded AU/CA completion: an incomplete in-scope template asks for its missing facts.
  const countryLookup = country ? planCountryLookup(country, raw) : null;
  if (countryLookup?.kind === "blocked") {
    const citation = escapeCitationLiteral(raw);
    return { contract, local: { citation, reply: `${citation}\n⚠️ ${COUNTRY_FORM_CONFLICT_WARNING}`, warningMsg: COUNTRY_FORM_CONFLICT_WARNING, status: "warning" as const }, detection, country, countryLookup: null };
  }
  if (contract.route === "preserve") return { contract, local: country && !contract.conflicts.length && !contract.unsupported.length ? renderCountryLocal(country) : preserved(), detection, country, countryLookup: null };
  const eu = contract.route === "foreign" ? planContinentalLookup(raw) : null;
  if (eu) return { contract, local: null, detection: null, country: null, countryLookup: eu };
  const nz = contract.route === "foreign" && contract.jurisdiction === "NZ" ? planNzscLookup(raw) : null;
  const ie = contract.route === "foreign" && contract.jurisdiction === "IE" ? planIescLookup(raw) : null;
  if (nz || ie) return { contract, local: null, detection: null, country: null, countryLookup: nz ?? ie };
  const singapore = contract.route === "foreign" && contract.jurisdiction === "SG" ? planSingaporeLookup(raw) : null;
  if (singapore) return { contract, local: null, detection: null, country: null, countryLookup: singapore };
  const scottish = contract.route === "foreign" && contract.jurisdiction === "UK" ? planScottishLookup(raw) : null;
  if (scottish) return { contract, local: null, detection: null, country: null, countryLookup: scottish };
  if (country) return { contract, local: renderCountryLocal(country), detection, country, countryLookup: countryLookup?.kind === "lookup" ? countryLookup.request : null };
  // Only complete supported case forms. Existing literature ambiguity gates stay authoritative.
  const rendered = detection?.kind === "case" && detection.confidence === "deterministic" &&
    (!manual?.sourceType || manual.sourceType === detection.sourceType) ? renderForeignDetection(detection) : null;
  const local = rendered && !rendered.missing.length ? {
    citation: rendered.citation,
    reply: `${rendered.citation}\n⚠️ ${[...rendered.warnings, "עוצב לפי הפרטים שסופקו; זהות המקור לא אומתה."].join(" ")}`,
    warningMsg: rendered.warnings[0] ?? "זהות המקור לא אומתה.",
  } : null;
  return { contract, local, detection, country, countryLookup: null };
}
export function pastedCaseRequest(raw: string, contract: PastedCitationContract) {
  if (contract.route !== "foreign" || contract.sourceKind !== "case" || raw !== contract.rawInput || (contract.jurisdiction === "AU" || contract.jurisdiction === "CA" || isPlannedJurisdiction(contract.jurisdiction)) ||
    !rulepackLookupEligible("case", contract.jurisdiction === "US" || contract.jurisdiction === "UK" ? contract.jurisdiction : "UNKNOWN") ||
    (citationSourceKind(contract.manualChoice?.sourceType) && citationSourceKind(contract.manualChoice?.sourceType) !== "case")) return null;
  const detection = detectForeignSource(raw);
  const parsedFields: Record<string, string> = contract.jurisdiction === "US" ? { ...parseUsReporterLocator(raw) } : {};
  if (detection?.kind === "case") for (const [k,v] of Object.entries(detection.fields)) if (typeof v === "string" && v) parsedFields[k] = v;
  if (!parsedFields.caseName) {
    const name = raw.match(/^\s*(.+?\s+v(?:s)?\.?\s+.+?)(?:\s*[,([]\s*(?:\d|\[)|\s*\(|\s*\[|$)/);
    if (name) parsedFields.caseName = name[1].trim().replace(/[,\s]+$/, "");
  }
  // An explicit decision parenthetical is structure, not part of the parties.
  const decision = raw.match(/\(([^()]+?)\s+((?:17|18|19|20)\d{2})\)\s*$/);
  if (decision && contract.evidence.some(e => e.signal === "court" && e.span.start >= (decision.index ?? raw.length))) {
    parsedFields.caseName = parsedFields.caseName?.split(/\s*\(/)[0].trim() ?? "";
    parsedFields.court = decision[1];
    parsedFields.year = decision[2];
  }
  // A bare decision year right after the parties ("R v Jogee [2016]", "X v Y (1954)")
  // is the user's own fact: keep it, so it survives even when a looked-up neutral
  // citation or report is not accepted. The server already reads the same year.
  if (!parsedFields.year && parsedFields.caseName) {
    const bare = raw.match(/^\s*(.+?)[,\s]*[[(]((?:17|18|19|20)\d{2})[\])]\s*\.?\s*$/);
    if (bare && citationBindingText(bare[1]) === citationBindingText(parsedFields.caseName)) parsedFields.year = bare[2];
  }
  // Preserve the supplied year of an incomplete UK neutral citation.
  if (contract.jurisdiction === "UK" && !parsedFields.year && parsedFields.caseName) {
    const partial = raw.match(/^\s*(.+?)[,\s]*\[((?:17|18|19|20)\d{2})\]\s*(?:UKSC|UKHL|UKPC|EWCA(?:\s+(?:Civ|Crim))?|EWHC)\s*\.?\s*$/i);
    if (partial && citationBindingText(partial[1]) === citationBindingText(parsedFields.caseName)) parsedFields.year = partial[2];
  }
  return { enabled: true, kind: "case" as const, jurisdiction: contract.jurisdiction === "US" || contract.jurisdiction === "UK" ? contract.jurisdiction : "UNKNOWN", rawInput: raw, parsedFields };
}
export function renderPastedCaseResponse(contract: PastedCitationContract, request: ReturnType<typeof pastedCaseRequest>, response: unknown) {
  if (!request) return null;
  const fl = response as { kind?: string; rawInput?: string; identity?: { matched?: boolean; jurisdiction?: "US" | "UK"; conflicts?: string[] }; fields?: Record<string, unknown> } | null;
  const siblingFields = ["bookTitle", "chapterTitle", "articleTitle", "journal", "authors", "editors", "translators", "statuteName", "code", "titleNumber"];
  const changedSuppliedField = Object.entries(request.parsedFields).some(([k,v]) =>
    typeof fl?.fields?.[k] === "string" && citationBindingText(String(fl.fields[k])) !== citationBindingText(v));
  if (request.rawInput !== contract.rawInput || (fl?.kind && fl.kind !== request.kind) ||
    (fl?.rawInput && citationBindingText(fl.rawInput) !== citationBindingText(contract.rawInput)) ||
    (fl?.fields && Object.keys(fl.fields).some(k => siblingFields.includes(k))) || changedSuppliedField) {
    const warningMsg = "פרטי המקור שהוחזרו סותרים את הקלט או את סוג המקור; הקלט נשמר ללא השלמה.";
    return { citation: escapeCitationLiteral(contract.rawInput), reply: `${escapeCitationLiteral(contract.rawInput)}\n⚠️ ${warningMsg}`, warningMsg };
  }
  if (fl?.identity?.matched && fl.fields && !Object.keys(fl.fields).some(k => ["caseName", "court", "reporter", "year", "firstPage", "neutral", "docket"].includes(k))) return null;
  const jurisdiction = fl?.identity?.jurisdiction ?? (request.jurisdiction === "US" || request.jurisdiction === "UK" ? request.jurisdiction : undefined);
  if (fl?.identity?.conflicts?.length || (fl?.identity?.jurisdiction && request.jurisdiction !== "UNKNOWN" && fl.identity.jurisdiction !== request.jurisdiction)) {
    const warningMsg = "פרטי השיפוט שהוחזרו סותרים את הבחירה או הקלט; המקור שסופק נשמר ללא השלמה.";
    return { citation: escapeCitationLiteral(contract.rawInput), reply: `${escapeCitationLiteral(contract.rawInput)}\n⚠️ ${warningMsg}`, warningMsg };
  }
  if (fl?.identity?.matched && !fl.identity.conflicts?.length && (jurisdiction === "US" || jurisdiction === "UK") &&
    (request.jurisdiction === "UNKNOWN" || jurisdiction === request.jurisdiction) && fl.fields) {
    const suppliedKeys = ["caseName", "court", "reporter", "docket", "year", "decisionDate", "volume", "firstPage", "pinpoint", "paragraph", "neutral", "parallel", "unparsedRemainder"];
    const safeFields = Object.fromEntries(Object.entries(fl.fields).filter(([k,v]) => suppliedKeys.includes(k) && typeof v === "string"));
    const rendered = renderForeignDetection({ kind: "case", jurisdiction, sourceType: jurisdiction === "US" ? "foreign_case_us" : "foreign_case_other",
      confidence: "deterministic", fields: { ...safeFields, ...request.parsedFields } });
    if (rendered) {
      const warnings = [...rendered.warnings, ...(rendered.missing.length ? ["חסרים פרטים: " + rendered.missing.join(", ")] : [])];
      return { citation: rendered.citation, reply: rendered.citation + (warnings.length ? `\n⚠️ ${warnings.join(" ")}` : ""), warningMsg: warnings[0] };
    }
  }
  const warningMsg = "לא אומתה התאמת המקור לפרטים שסופקו; הקלט נשמר ללא השלמה.";
  return { citation: escapeCitationLiteral(contract.rawInput), reply: `${escapeCitationLiteral(contract.rawInput)}\n⚠️ ${warningMsg}`, warningMsg };
}
export function readPastedCitationSafety(contract: PastedCitationContract, response: unknown) {
  const c = (response as { pastedCitation?: PastedCitationContract } | null)?.pastedCitation;
  if (!c) return null; // Existing supported article/statute/recovery protocols remain unchanged.
  if (c.version !== 1 || c.fingerprint !== contract.fingerprint || c.rawInput !== contract.rawInput || c.route === "preserve") {
    const warningMsg = c.version === 1 && c.route === "preserve" && Array.isArray(c.conflicts) && Array.isArray(c.unsupported)
      ? pastedCitationWarning(c) : "תוצאת האזכור אינה תואמת לקלט; הקלט נשמר ללא השלמה.";
    return { citation: escapeCitationLiteral(contract.rawInput), reply: `${escapeCitationLiteral(contract.rawInput)}\n⚠️ ${warningMsg}`, warningMsg };
  }
  return null;
}