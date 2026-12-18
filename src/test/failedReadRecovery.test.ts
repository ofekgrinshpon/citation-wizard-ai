import { describe, expect, it } from "vitest";
import type { Intake, SearchResult } from "../../supabase/functions/legal-research-v2/types";
import {
  primaryCaseScore, selectReadAlternative, wantsCaseLaw,
} from "../../supabase/functions/legal-research-v2/tools/failedReadRecovery";
import { normalizeMalformedUrl } from "../../supabase/functions/legal-research-v2/shared/urlNormalize";

const intake = {
  question: "בחן את ההודעה המוקדמת לפי הפסיקה",
  attachments: [{ file_name: "private-document.pdf" }],
  task_plan: { requirements: [], external_search: true, document_scope: "full" },
  docket_obligations: [], statute_obligations: [],
} as unknown as Intake;
const broken: SearchResult = {
  title: "הודעת הפיטורים המוקדמת", result_id: "R1", origin: "perplexity:web",
  possible_source_type: "journal_article", url: "https://journal.example.org/broken",
};
const court: SearchResult = {
  title: 'ע"א 4578/21 פסק דין', result_id: "R2", origin: "perplexity:raw_web",
  url: "https://court.gov.il/decision.pdf", candidate_kind: "document",
};
const local: SearchResult = {
  title: 'רע"א 101/22 פסק דין', result_id: "R3", origin: "corpus",
  local_document_id: "d502c3f0-cc4b-480f-be45-afb2548ead1b", possible_source_type: "caselaw",
  candidate_kind: "local_document",
};
function choose(rows: SearchResult[], options: Partial<Parameters<typeof selectReadAlternative>[0]> = {}) {
  return selectReadAlternative({ intake, discovered: new Map([broken, ...rows].map(r => [r.result_id, r])),
    failedResultId: broken.result_id, ...options });
}

describe("a failed public read can select one already-discovered alternative", () => {
  it("uses a server-local case first and returns just the handle, even with attached documents", () => {
    expect(choose([court, local])).toEqual({ result_id: local.result_id, reason: "primary_case" });
    expect(choose([court, local], { attemptedIds: ["R3"] })).toEqual({ result_id: court.result_id, reason: "primary_case" });
    expect(choose([court, local], { attemptedIds: ["R2", "R3"] })).toBeNull();
    expect(choose([court], { intake: { ...intake, attachments: [] }, failedResultId: undefined, failedUrl: broken.url }))
      .toEqual({ result_id: court.result_id, reason: "primary_case" });
  });

  it("distinguishes case law from articles and incidental snippet references", () => {
    expect(primaryCaseScore({ ...broken, title: court.title })).toBeLessThan(0);
    expect(primaryCaseScore({ ...court, title: "תקציר פסק דין" })).toBeLessThan(0);
    expect(primaryCaseScore({ ...court, title: "פירוש לסעיף", snippet: court.title, possible_docket: "4578/21",
      url: "https://example.org/article" })).toBe(0);
    expect(wantsCaseLaw({ ...intake, question: "בדיקת הסכם",
      task_plan: { ...intake.task_plan!, requirements: ["בדוק לאור פסקי הדין"] } })).toBe(true);
    expect(wantsCaseLaw({ ...intake, question: "ללא פסיקה" })).toBe(false);
    expect(wantsCaseLaw({ ...intake, question: "review against case law" })).toBe(true);
  });

  it("rejects dead, duplicate, unknown, untrusted and blocked handles", () => {
    for (const url of ["https://journal.example.org/broken?utm_campaign=test#x", "http://127.0.0.1/private",
      "https://publisher.example.org/login", "https://sci-hub.example.org/test", "https://user@host.org/test",
      "https://public.example.org/a?token=abc"]) expect(choose([{ ...court, url }])).toBeNull();
    expect(choose([court], { attemptedUrls: [court.url] })).toBeNull();
    expect(choose([court], { failedResultId: "unknown" })).toBeNull();
    expect(choose([court], { failedUrl: court.url })).toBeNull();
    expect(choose([{ ...court, candidate_kind: "discovery_entry" }])).toBeNull();
    expect(choose([{ ...local, origin: "user_document" }])).toBeNull();
    expect(choose([{ ...local, local_document_id: "not-issued" }])).toBeNull();
    expect(choose([court], { intake: { ...intake, task_plan: { ...intake.task_plan!, external_search: false } } })).toBeNull();
    expect(choose([court], { intake: { ...intake, task_plan: { ...intake.task_plan!, search_scope: "corpus" } } })).toBeNull();
  });

  it("keeps the precise proceeding type and number for a named judgment", () => {
    const target = { docket: 'ע"א 4578/21' };
    const named = { ...intake, docket_obligations: [{ display: target.docket, docket_id: "ca-4578-21", variants: [] }] };
    expect(choose([local, court], { intake: named })).toEqual({
      result_id: court.result_id, reason: "same_authority", expected_identity: target,
    });
    expect(choose([local, { ...court, title: 'ע"פ 4578/21' }], { intake: named })).toBeNull();
    expect(choose([local], { intake: named, expected: { docket: 'רע"א 101/22' } })).toBeNull();
    expect(choose([local], { intake: { ...intake, question: "הפסיקה בתיק 4578/21" } })).toBeNull();
    expect(choose([local], { expected: target })).toBeNull();
    expect(choose([court], { expected: { docket: 7 as never } })).toBeNull();
    const district = { docket: 'ת"א 30724-02-18' };
    expect(choose([{ ...court, title: district.docket }], { expected: district })?.reason).toBe("same_authority");
  });

  it("preserves a statute and section and rejects a different section", () => {
    const expected = { statute: "חוק החוזים (חלק כללי)", section: "17" };
    const law = { ...court, title: expected.statute, possible_source_type: "israeli_law" };
    expect(choose([local, law], { expected })?.expected_identity).toEqual(expected);
    expect(choose([{ ...law, expected_identity: { ...expected, section: "18" } }], { expected })).toBeNull();
  });

  it("requires positive bibliographic equivalence for an alternate copy", () => {
    const academic = { ...intake, question: "אתר עותק של המאמר" };
    const other = { ...broken, result_id: "R4", url: "https://university.example.org/article.pdf" };
    expect(choose([other], { intake: academic })).toBeNull();
    const doi = "10.1111/abcd.2020.807";
    expect(choose([{ ...broken, snippet: doi }, { ...other, snippet: doi }], { intake: academic }))
      .toEqual({ result_id: other.result_id, reason: "same_work" });
  });
});

describe("URL cleanup preserves balanced final punctuation", () => {
  it.each(["https://example.org/Judgment_(2024)", "https://example.org/?id=17(b)",
    "https://example.org/a[1]", "https://example.org/A_(x_(y))"])("keeps the untouched URL %s", url => {
    expect(normalizeMalformedUrl(url)).toBe(url);
    expect(normalizeMalformedUrl("(" + url + ")")).toBe(url);
    expect(normalizeMalformedUrl("[" + url + "]")).toBe(url);
  });
});
