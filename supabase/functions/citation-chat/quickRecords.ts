import { CITATION_RULES } from "../_shared/citationEngine.ts";
import { ingestOfficialLawRecord, lawIdentityKey, officialLawPdfUrl } from "../_shared/israeliLaw/catalogImport.ts";
import { resolveIsraeliPrimaryLaw } from "../_shared/israeliLaw/resolver.ts";
import { escapeCitationLiteral } from "../_shared/citationPure/segments.ts";
import { isEuRegulation } from "../_shared/quickSplit.ts";

// Pinned records read 2026-12-29. Bound to the exact enacted text/document pair,
// just as officialLookup.ts does for KNS_Law type 6002, subtype 6041.
// KNS_IsraelLawName (IsraelLawID 2000479) -> KNS_Law 2002251 -> KNS_DocumentLaw.
const penal = ingestOfficialLawRecord({
  record: { BillID: 2002251, Name: 'חוק העונשין, התשל"ז-1977', StatusID: 118,
    PublicationDate: "1977-08-04T00:00:00", PublicationSeriesDesc: "ספר החוקים", MagazineNumber: 864, PageNumber: 226 },
  documents: [{ BillID: 2002251, GroupTypeDesc: "חוק - פרסום ברשומות", FilePath: "https://fs.knesset.gov.il/9/law/9_lsr_311018.PDF" }],
  currentIdentity: [{ Name: 'חוק העונשין, התשל"ז-1977', LawValidityDesc: "תקף" }],
  checkedAt: "2026-12-29",
});
// KNS_Bill + KNS_DocumentBill. Basic laws have an undated title (rule 4.3).
const basic = [
  { id: 174541, name: "חוק-יסוד: כבוד האדם וחירותו", issue: 1391, page: 150,
    published: "1992-03-25", document: "https://fs.knesset.gov.il/12/law/12_lsr_211801.PDF" },
];

function normalizedTitle(raw: string) {
  return lawIdentityKey(raw.trim().replace(/\.$/, "").replace(/^חוק[-־–— ]יסוד(?:\s*:\s*|\s+)/, "חוק-יסוד: "));
}

// CELEX 32016R0679, https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng
const GDPR_TITLE = "Regulation (EU) 2016/679";
const GDPR_OJ = "2016 O.J. (L 119) 1";

// Parse only a supplied, well-formed pinpoint. The article must be 1–99.
// This formats the provided subdivision, not a verification of its content.
function gdprPinpoint(input: string): string | null {
  if (!input) return "";
  const point = /^(?:arts?\.?|articles?|ס['׳]|סעיף)\s*([1-9]\d?)(?:\s*\(([1-9]\d?)\)(?:\s*\(([a-z])\))?(?:\s*[-–]\s*\(([1-9]\d?|[a-z])\))?)?$/iu.exec(input);
  if (!point) return null;
  const [, article, paragraph, letter, last] = point;
  if (last) {
    const ascending = letter ? /^[a-z]$/i.test(last) && letter.toLowerCase() < last.toLowerCase()
      : Number(paragraph) < Number(last);
    if (!ascending) return null;
  }
  return ", art. " + article + (paragraph ? `(${paragraph})` : "") +
    (letter ? `(${letter})` : "") + (last ? `–(${last})` : "");
}

// A bare EU number is not a case. Consume the entire recognized input or
// return null. A different journal locator, qualifier or alias must survive
// as unresolved original text instead of being replaced by the pinned record.
export function euCitation(raw: string): string | null {
  if (!isEuRegulation(raw)) return null;
  const compact = raw.trim().replace(/[’‘]/gu, "'").replace(/\s+/g, " ").replace(/\.$/, "");
  const start = /^(?:GDPR|General Data Protection Regulation|Regulation\s*\(EU\)\s*2016\/679)(?=$|[\s,])/i.exec(compact);
  if (!start) return null;
  let rest = compact.slice(start[0].length).trim();
  rest = rest.replace(/^of the European Parliament and of the Council(?: of 27 April 2016)? on the protection of natural persons with regard to the processing of personal data and on the free movement of such data(?:, and repealing Directive 95\/46\/EC)?(?: \(General Data Protection(?: Regulation)?\))?(?=$|[, ])/i, "").trim();
  // Accept a parenthetical abbreviation, or the usual Hebrew label. The
  // second alternative is the damaged RTL parenthesis seen in PDF pastes.
  const label = /(?:\(להלן\s*[:.]?\s*GDPR\)|\(להלן\s*\.\s*\(GDPR\)?)$/i.exec(rest);
  const alias = label ?? /\(GDPR\)$/i.exec(rest);
  if (alias) rest = rest.slice(0, alias.index).trim();
  else if (/^\(GDPR\)(?=$|[ ,])/i.test(rest)) rest = rest.slice(6).trim();
  const hasAbbreviation = !label && /\(GDPR\)/i.test(compact);
  // Allow the known O.J. citation on either side of the pinpoint, but not
  // twice, and never discard a mismatched year, series, issue or first page.
  rest = rest.replace(/^,\s*/, "");
  if (rest === GDPR_OJ) rest = "";
  else if (rest.startsWith(GDPR_OJ + ", ")) rest = rest.slice(GDPR_OJ.length + 2);
  else if (rest.endsWith(", " + GDPR_OJ)) rest = rest.slice(0, -GDPR_OJ.length - 2);
  const pinpoint = gdprPinpoint(rest);
  if (pinpoint === null) return null;
  const suffix = label ? " (להלן: GDPR)" : hasAbbreviation ? " (GDPR)" : "";
  return GDPR_TITLE + pinpoint + ", " + GDPR_OJ + suffix + ".";
}

export function quickRecord(raw: string): string | null {
  if (isEuRegulation(raw)) return euCitation(raw);
  const title = normalizedTitle(raw);
  const law = basic.find(row => normalizedTitle(row.name) === title && officialLawPdfUrl(row.document));
  if (law) return CITATION_RULES.basic_law.template
    .replace("{lawName}", escapeCitationLiteral(law.name.replace(/^חוק-יסוד: /, "")))
    .replace("{collection}", 'ס"ח').replace("{firstPage}", String(law.page));
  if (penal) {
    const found = resolveIsraeliPrimaryLaw(raw, [penal]);
    if (found?.status === "valid" && found.publicationVerified) return found.citation;
  }
  return null;
}
