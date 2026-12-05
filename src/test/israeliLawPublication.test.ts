import { describe, expect, it } from "vitest";
import catalog from "../../supabase/functions/_shared/israeliLaw/catalog.json";
import { ingestOfficialLawRecord, officialLawPdfUrl } from "../../supabase/functions/_shared/israeliLaw/catalogImport";
import { OFFICIAL_LAW_CATALOG, resolveIsraeliPrimaryLaw } from "../../supabase/functions/_shared/israeliLaw/resolver";
import { CHAT_HOST, RUNNER_HOST, WORD_HOST, planCitationEvidence, planLocalCitation } from "@/lib/citationPlanner";
const cases = [
  ['חוק החוזים האחידים, התשמ"ג-1982', 1068, 8, '10_lsr_208383.PDF'],
  ['חוק החוזים האחידים, התשכ"ד-1964', 418, 58, '5_lsr_208379.PDF'],
  ['חוק החוזים האחידים (תיקון מס\' 5), התשע"ה-2014', 2484, 109, '19_lsr_306610.pdf'],
  ['חוק השליחות, התשכ"ה-1965', 462, 220, '5_lsr_209709.PDF'],
  ['חוק המתנה, התשכ"ח-1968', 529, 102, '6_lsr_210199.PDF'],
  ['חוק השומרים, התשכ"ז-1967', 496, 52, '6_lsr_209701.PDF'],
  ['חוק הירושה, התשכ"ה-1965', 446, 63, '5_lsr_208455.PDF'],
] as const;
describe('official Israeli primary-law publication resolution', () => {
  it('accepts all seven actually read enacted catalog tuples', () => expect(OFFICIAL_LAW_CATALOG).toHaveLength(7));
  it.each(cases)('binds %s to its own issue %s and printed page %s', (raw, issue, page, file) => {
    const result = resolveIsraeliPrimaryLaw(raw + ' פרסום מקורי');
    expect(result?.publicationVerified).toBe(true);
    expect(result?.publication).toMatchObject({ issue, firstPage: page });
    expect(result?.publication?.sourceUrl).toContain(file);
    expect(result?.citation).toContain(`ס"ח ${page}`);
  });
  it('never uses 12 on the repealed 1964 entry for the 1982 original', () => {
    const r = resolveIsraeliPrimaryLaw('חוק החוזים האחידים 1982 פרסום מקורי');
    expect(r?.publication?.recordId).toBe(147393); expect(r?.publication?.firstPage).toBe(8);
    expect(r?.citation).not.toContain('ס"ח 12');
  });
  it('keeps Rule 4.2 current-law section cites short and the section separate', () => {
    const r = resolveIsraeliPrimaryLaw('סעיף 2 לחוק החוזים האחידים');
    expect(r?.citation).toBe('ס\' 2 לחוק החוזים האחידים, התשמ"ג–1982.');
    expect(r?.pinpoint).toBe('2'); expect(r?.citation).not.toContain('ס"ח');
  });
  it('explicit original section request returns page 8, not section 2', () => {
    const r = resolveIsraeliPrimaryLaw('סעיף 2 לחוק החוזים האחידים 1982 פרסום מקורי');
    expect(r?.publicationVerified).toBe(true); expect(r?.publication?.firstPage).toBe(8);
    expect(r?.citation).toBe('סעיף 2 לחוק החוזים האחידים 1982 פרסום מקורי');
    expect(r?.status).toBe('warning');
    expect(r?.reply).toContain('לא אומת שהסעיף מופיע בנוסח הפרסום הזה');
  });
  it('does not silently substitute the current edition for an unspecified original', () => {
    const r = resolveIsraeliPrimaryLaw('חוק החוזים האחידים פרסום מקורי');
    expect(r?.status).toBe('warning'); expect(r?.publication).toBeUndefined(); expect(r?.citation).toContain('[חסר:');
  });
  it('preserves supplied locator without verifying it', () => {
    const raw = 'חוק השליחות, התשכ"ה-1965, ס"ח 63.';
    const r = resolveIsraeliPrimaryLaw(raw); expect(r?.citation).toBe(raw); expect(r?.publicationVerified).toBe(false);
  });
  it('unknown original remains visibly incomplete, never inherits Inheritance 63', () => {
    const r = resolveIsraeliPrimaryLaw('חוק אחר 1965 פרסום מקורי');
    expect(r?.citation).toContain('[חסר: פרסום רשמי מאומת]'); expect(r?.publication).toBeUndefined();
  });
  it('mismatched Hebrew/year pair does not complete', () => {
    expect(resolveIsraeliPrimaryLaw('חוק החוזים האחידים, התשכ"ד-1982')?.publicationVerified).toBe(false);
  });
  it('unknown amendment does not become the original or amendment 5', () => {
    expect(resolveIsraeliPrimaryLaw('חוק החוזים האחידים (תיקון מס\' 6) 2014')?.publication).toBeUndefined();
  });
  it('explicit old edition is not swapped for the current one', () => {
    expect(resolveIsraeliPrimaryLaw('סעיף 2 לחוק החוזים האחידים 1964')?.publication?.firstPage).toBe(58);
  });
  it.each([CHAT_HOST, RUNNER_HOST, WORD_HOST])('shared production $host planner uses exact official page', caps => {
    const raw = 'חוק השליחות 1965 פרסום מקורי';
    const r = planLocalCitation({ evidence: planCitationEvidence(raw, null), input: raw, sourceType: 'primary_legislation', isPinpoint: false, manual: false }, caps);
    expect('resolution' in r && r.resolution.citation).toContain('ס"ח 220');
  });
  it('a lone repealed catalog entry cannot satisfy an unspecified original', () => {
    const old = OFFICIAL_LAW_CATALOG.filter(r => r.year === 1964);
    expect(resolveIsraeliPrimaryLaw('חוק החוזים האחידים פרסום מקורי', old)?.publication).toBeUndefined();
  });
  it('user-supplied network destinations are preserved, never used as evidence', () => {
    const r = resolveIsraeliPrimaryLaw('חוק השליחות 1965 https://127.0.0.1/private');
    expect(r?.publication).toBeUndefined(); expect(r?.citation).toContain('https://127.0.0.1/private');
  });
  it('manual foreign classification cannot route to Israeli law', () => {
    const raw = 'חוק השליחות 1965';
    const r = planLocalCitation({ evidence: planCitationEvidence(raw, null), input: raw, sourceType: 'foreign_statute_uk', isPinpoint: false, manual: true }, CHAT_HOST);
    expect('resolution' in r && r.resolution.citation.includes('ס"ח 220')).toBe(false);
  });
});
describe('official ingestion rejects wrong evidence', () => {
  const seed = catalog[5];
  it('bill 676 page 52 is not enacted Guardians proof', () => {
    expect(ingestOfficialLawRecord({ ...seed, record: { ...seed.record, Name: 'הצעת חוק השומרים, התשכ"ז-1967', MagazineNumber: 676, PageNumber: 52, PublicationSeriesDesc: 'הצעות חוק' } })).toBeNull();
  });
  it('legal_documents digits near top cannot establish publication', () => {
    expect(ingestOfficialLawRecord({ title: 'חוק השומרים', content: '52 496 1967' })).toBeNull();
  });
  it('foreign record relation cannot donate a document URL', () => {
    expect(ingestOfficialLawRecord({ ...seed, documents: catalog[6].documents })).toBeNull();
  });
  it('a proposal PDF cannot prove enacted publication', () => {
    expect(ingestOfficialLawRecord({ ...seed, documents: [{ ...seed.documents[0], GroupTypeDesc: 'הצעת חוק לקריאה הראשונה', FilePath: 'https://fs.knesset.gov.il/6/law/6_ls1_288912.PDF' }] })).toBeNull();
  });
  it.each(['https://evil.example/6/law/6_lsr_209701.PDF', 'http://fs.knesset.gov.il/6/law/6_lsr_209701.PDF', 'https://fs.knesset.gov.il/6/law/6_lsr_209701.PDF?redirect=x', 'https://fs.knesset.gov.il/6/law/6_lsr_ec_317323.PDF'])('rejects unsafe or different document %s', url => expect(officialLawPdfUrl(url)).toBeNull());
});
