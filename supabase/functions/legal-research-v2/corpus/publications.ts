/**
 * Public page references for gaps in the library. Never populate legal_documents
 * with partial material or equate a matching file with applicable law.
 * The reader is offline: the caller must supply the complete original PDF.
 */
import { lawKey, titleYear, classifyEdition, editionDetail } from "./editions.ts";

interface Publication {
  id: string;
  title: string;
  relatedAct?: string;
  form: "original" | "amendment" | "approval";
  url: string;
  sha256: string;
  /** Physical PDF page numbers counted from 1, including the cover. */
  pages: Record<string, number[]>;
  /** These pages need visual checking, not automatic transcription. */
  reviewOnly: string[];
}

const publications: Publication[] = [
  {
    id: "7_lsr_209679", title: "חוק השכירות והשאילה, תשל״א–1971", form: "original",
    url: "https://fs.knesset.gov.il/7/law/7_lsr_209679.pdf",
    sha256: "4b80a4e53cff29600429ea0d474aa8df93993c367a92cfba5d7f2fc2f1570c5b",
    pages: { "2": [1], "2(ג)": [1], "7": [1,2], "7(א)": [1], "7(ב)": [2], "8": [2], "9": [2], "10": [2] },
    reviewOnly: ["9"],
  },
  {
    id: "20_lsr_389390", title: "חוק השכירות והשאילה (תיקון), התשע״ז–2017", form: "amendment",
    url: "https://fs.knesset.gov.il/20/law/20_lsr_389390.pdf",
    sha256: "d847aaeb9e664b2d5731981bba0ac44e3a990a4c340b17b38e62bc2f4527eaa7",
    // 25ח etc. are embedded provisions, not sections of the amending act.
    pages: { "16": [11], "16(א)": [11], "16(ב)": [11],
      "embedded:25ח": [6], "embedded:25יד": [8], "embedded:25טו": [9,10] },
    reviewOnly: ["embedded:25ח","embedded:25יד","embedded:25טו"],
  },
  {
    id: "labor-general-approval",
    title: "אישור כללי בדבר תשלומי מעבידים לקרן פנסיה ולקופת ביטוח במקום פיצויי פיטורים",
    relatedAct: "חוק פיצויי פיטורים, תשכ״ג–1963",
    form: "approval",
    url: "https://www.gov.il/BlobFolder/guide/provisions-for-severance-pay/he/workers-rights_dismissal-and-termination-of-work_provisions-for-severance-pay_procedures_insurance-fund-instead-of-severance-pay.pdf",
    sha256: "cd60bf1c876fe02a6e7724bf1b39dcc14a5d8c928c7066fe1c7bdcfd11999976",
    pages: { opening: [1], "2_lead": [1,2], "2(א)": [2] },
    reviewOnly: [],
  },
];

/** Explicit companion material, separate from the candidate set even when
 * dated retrieval fails. Do not infer a missing edition from its amendment. */
export function relatedPublications(title: string) {
  const key = lawKey(title);
  const year = titleYear(title);
  const kind = classifyEdition(title).edition;
  if (editionDetail(title)?.startsWith("amendment/")) return [];
  return publications.flatMap(p => {
    const direct = lawKey(p.title) === key;
    const related = p.relatedAct && lawKey(p.relatedAct) === key;
    if (!direct && !related) return [];
    if (kind === "amendment" && p.form !== "amendment") return [];
    if (year && (related || p.form === "original" || kind === "amendment") &&
        titleYear(related ? p.relatedAct! : p.title) !== year) return [];
    // A short title from the wrong historical family must not be widened.
    if (year && kind !== "amendment" && p.form === "amendment" &&
        !publications.some(a => a.form === "original" && lawKey(a.title) === key && titleYear(a.title) === year)) return [];
    if (year && direct && p.form === "approval") return [];
    return [{ id: p.id, title: p.title, form: p.form, url: p.url, sha256: p.sha256,
      locators: Object.keys(p.pages), discovery_only: true as const, coverage: "unreviewed" as const }];
  });
}

export async function verifyPublication(id: string, file: Uint8Array) {
  const p = publications.find(item => item.id === id);
  if (!p || file.byteLength > 64 * 1024 * 1024 ||
      new TextDecoder().decode(file.subarray(0,5)) !== "%PDF-") return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(file)));
  if (Array.from(digest, b => b.toString(16).padStart(2,"0")).join("") !== p.sha256) return null;
  // Return the identity only. Caller-owned file buffers can still change.
  return {
    id: p.id, sha256: p.sha256, title: p.title, form: p.form, url: p.url,
    coverage: "unreviewed" as const,
    locate(locator: string) {
      if (!Object.prototype.hasOwnProperty.call(p.pages, locator)) return null;
      const pages = [...p.pages[locator]];
      return { pages, url: p.url + "#page=" + pages[0], manual_review: p.reviewOnly.includes(locator),
        discovery_only: true as const };
    },
  };
}

type ExtractPages = (pdf: Uint8Array) => Promise<{ totalPages: number; text: string[] }>;

/** Read only the requested locations from a recognized local copy. Page text
 * may include adjacent instruments or OCR noise. It is never a quote or a
 * section of the principal law. No PDF parser sees unrecognized bytes. */
export async function readPublicationPages(
  id: string, pdf: Uint8Array, locators: string[], extract: ExtractPages,
) {
  if (!locators.length || locators.length > 32 || pdf.byteLength > 64 * 1024 * 1024) return null;
  const copy = new Uint8Array(pdf);
  const publication = await verifyPublication(id, copy);
  if (!publication) return null;
  const locations = new Map<string, NonNullable<ReturnType<typeof publication.locate>>>();
  for (const key of locators) {
    const target = publication.locate(key);
    if (!target) return null;
    locations.set(key, target);
  }
  const pages = await extract(copy);
  if (pages.totalPages !== pages.text.length) return null;
  const matches = [];
  for (const [locator, target] of locations) {
    if (target.pages.some(p => !pages.text[p-1]?.trim())) return null;
    matches.push({ ...target, locator,
      // Never hand off a known damaged provision as a transcription.
      discovery_pages: target.manual_review ? [] : target.pages.map(page => ({
        page, text: pages.text[page-1],
      })),
    });
  }
  return { id: publication.id, title: publication.title, sha256: publication.sha256,
    coverage: publication.coverage, matches };
}
