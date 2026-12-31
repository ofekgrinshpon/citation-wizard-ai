// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  DESIGN_A_TOOL, parsePlan, readVerified, selectCandidate, type PlanBranch,
} from "../../supabase/functions/legal-research-v2/agent/designAPlan";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import type { SearchResult } from "../../supabase/functions/legal-research-v2/types";

const search = { query: "בדיקת הליך פומבי", scope: "web" } as const;
const plan: PlanBranch = { ...search, docket: "בג״ץ 5658/23", court: "supreme", kind: "judgment", paragraphs: [3, 9] };
const title = 'בית המשפט העליון – פסק דין בג"ץ 5658/23';
const hit: SearchResult = {
  result_id: "R1", title, url: "https://supremedecisions.court.gov.il/test.pdf",
  origin: "perplexity:web", candidate_kind: "document",
};
const summary: SearchResult = { ...hit, result_id: "R2", title: "תקציר " + title, url: "https://example.org/short" };

// Synthetic judicial text. Identity, positions and quotations all come from this local fixture.
const paragraph = "3. לאחר שעיינתי בטענות שהוגשו אני סבור שיש לקרוא את הוראות המסמך לפי הקשרן המלא.";
const body = [
  "בבית המשפט העליון", 'בג"ץ 5658/23', "בפני:", "כבוד השופט א׳ לדוגמה",
  "העותר: פלוני", "נגד", "המשיב: אלמוני", "פסק דין", "השופט א׳ לדוגמה:",
  "טענות הצדדים", "2. לטענת העותר אין יסוד לקריאה זו של הוראות המסמך המצורף להודעה.",
  "דיון והכרעה", paragraph, "4. ההמשך המפורש של הדיון בדוגמה.", "ניתן היום, 1.1.2024",
].join("\n");

async function fixture(extracted_text = body) {
  const store = new EvidenceStore();
  const source = await store.append({
    extracted_text, title, url: hit.url, origin: "web", is_actual_document: true, fetch_status: "ok",
  });
  return { store, source };
}

describe("research_plan instructions", () => {
  it("allows either independent search, with or without conditions", () => {
    expect(DESIGN_A_TOOL.name).toBe("research_plan");
    expect(parsePlan({ branches: [search, plan] })).toEqual([search, plan]);
    expect(parsePlan({ branches: [plan, { ...search, scope: "official" }] })).toHaveLength(2);
    expect(parsePlan({ branches: [{ ...plan, date: "2024-02-29" }] })).toHaveLength(1);
  });

  it("rejects malformed and unbounded requests as a unit", () => {
    for (const args of [null, {}, [], { branches: [] }, { branches: [search], retry: true },
      { branches: [search, plan, search] }, { branches: [null] }]) expect(parsePlan(args)).toBeNull();
    for (const extra of [
      { scope: "corpus" }, { query: " " }, { query: "x".repeat(401) }, { query: "https://example.org" },
      { url: hit.url }, { result_id: hit.result_id }, { next: { tool: "fetch" } }, { repeat: 1 },
      { docket: "5658/23" }, { docket: "בג״ץ 5658/23 ועוד" }, { docket: 42 }, { court: "other" },
      { kind: "summary" }, { date: "2023-02-29" }, { paragraphs: [] }, { paragraphs: [1, 1] },
      { paragraphs: [1, 2, 3] }, { paragraphs: [0] }, { paragraphs: [1.5] }, { paragraphs: ["1"] },
    ]) expect(parsePlan({ branches: [search, { ...plan, ...extra }] })).toBeNull();
  });
});

describe("conditional opening", () => {
  it("filters an explicit abstract and never chooses by ranking", () => {
    expect(selectCandidate(plan, [summary, hit])).toBe(hit);
    expect(selectCandidate(plan, [hit, summary])).toBe(hit);
    expect(selectCandidate(plan, [summary])).toBeNull();
    expect(selectCandidate(plan, [hit, { ...hit, result_id: "R3" }])).toBeNull();
    expect(selectCandidate(plan, [])).toBeNull();
  });

  it("does not infer any missing condition from search terms", () => {
    for (const b of [search, { ...plan, court: undefined }, { ...plan, docket: undefined },
      { ...plan, kind: undefined }, { ...plan, court: "national_labor" as const }]) {
      expect(selectCandidate({ ...b, query: title }, [hit])).toBeNull();
    }
  });

  it("requires a full typed, uncontested match and a safe document handle", () => {
    for (const bad of [
      { title: "פסק דין בג״ץ 5658/23", snippet: title }, { title: title.replace("פסק דין", "") },
      { title: title.replace("5658", "15658") }, { title: title.replace('בג"ץ', 'ע"א') },
      { title: title + "א" }, { title: title.replace("5658", "(ארצי) 5658") },
      { title: title + ' וגם ע"א 5477/22' }, { title: "החלטה בעניין " + title },
      { title: title.replace("פסק דין", "פסק דין חלקי") }, { snippet: "תמצית פסק הדין" },
      { snippet: "בית הדין הארצי לעבודה" }, { possible_docket: "5658/22" }, { possible_source_type: "summary" },
      { expected_identity: { docket: "ע״א 5658/23" } }, { candidate_kind: "discovery_entry" as const },
      { url: "http://localhost/test" }, { url: "https://example.org/search?q=1" },
      { url: "https://example.org@other.org/a" }, { url: undefined }, { result_id: "" },
    ]) expect(selectCandidate(plan, [{ ...hit, ...bad }])).toBeNull();
    expect(selectCandidate({ ...plan, scope: "official" }, [hit])).toBe(hit);
    expect(selectCandidate({ ...plan, scope: "official" }, [{ ...hit, url: "https://example.org/test" }])).toBeNull();
  });

  it("applies a requested date at both discovery and body verification", async () => {
    const dated = { ...plan, date: "2024-01-01" };
    const datedHit = { ...hit, title: title + " 1.1.2024" };
    expect(selectCandidate(dated, [hit])).toBeNull();
    expect(selectCandidate(dated, [datedHit])).toBe(datedHit);
    expect(selectCandidate(dated, [{ ...datedHit, published_date: "2024-01-02" }])).toBeNull();
    expect(selectCandidate(dated, [{ ...datedHit, snippet: "ניתן ביום 2/1/2024" }])).toBeNull();
    const { source, store } = await fixture();
    expect(readVerified({ ...dated, date: "2024-01-02" }, source, store).identity_match).toBe(false);
    expect(store.quoteRevision).toBe(0);
    expect(readVerified(dated, source, store).identity_match).toBe(true);
  });
});

describe("verified, position-bound reading", () => {
  it("returns what exists, the exact gap and a same-source handle, without selecting evidence", async () => {
    const { store, source } = await fixture();
    const read = readVerified(plan, source, store);
    expect(read).toMatchObject({
      identity_match: true, source_id: source.source_id, version: source.sha256, missing: [9],
      excerpts: [{ paragraph: 3, text: paragraph, role: "reasoning", truncated: false }],
    });
    const excerpt = read.excerpts[0];
    expect(excerpt.context).toContain("דיון והכרעה");
    expect(excerpt.following).toContain("4.");
    expect(source.extracted_text).toContain(excerpt.context + excerpt.text + excerpt.following);
    expect(store.quote(excerpt.quote_id!)).toMatchObject({ source_id: source.source_id, text: paragraph });
    expect(store.pinnedQuoteIds()).toEqual([]);
    expect(readVerified(plan, source, store)).toEqual(read);
    expect(store.quoteRevision).toBe(1);
  });

  it("accepts a typed national labor caption including a three-part docket", async () => {
    const b: PlanBranch = { ...plan, court: "national_labor", docket: "ע״ע 15868-04-18" };
    const labor = (s: string) => s.replace("בית המשפט העליון", "בית הדין הארצי לעבודה").replace('בג"ץ 5658/23', b.docket!);
    const candidate = { ...hit, title: labor(hit.title), possible_docket: "15868/04/18" };
    expect(selectCandidate(b, [candidate])).toBe(candidate);
    const { store, source } = await fixture(labor(body));
    expect(readVerified(b, source, store).identity_match).toBe(true);
  });

  it("checks the acquired body independently of apparent title, metadata and citations", async () => {
    const correct = await fixture();
    for (const wrong of [
      body.replace("5658/23", "5658/22") + "\nראו גם בג״ץ 5658/23",
      body.replace("בית המשפט העליון", "בית המשפט המחוזי"),
      body.replace("פסק דין", "החלטה"), body.replace("פסק דין", "פסק דין חלקי"),
      body.replace("פסק דין", "פסק דין\nתמצית פסק הדין"),
      "תקציר פסק הדין\n" + body, body.replace('בג"ץ 5658/23', 'בג"ץ 5658/23\nבג"ץ 9876/23'),
      title + "\n" + paragraph,
    ]) {
      const { source, store } = await fixture(wrong);
      source.body_identity = correct.source.body_identity;
      expect(readVerified(plan, source, store)).toMatchObject({ identity_match: false, excerpts: [], missing: [3, 9] });
      expect(store.quoteRevision).toBe(0);
    }
  });

  it("rejects detached, failed, private or non-document sources", async () => {
    const { source, store } = await fixture();
    expect(readVerified(plan, { ...source }, store).identity_match).toBe(false);
    for (const patch of [{ origin: "user_document" }, { is_actual_document: false }, { fetch_status: "error" }]) {
      const f = await fixture();
      Object.assign(f.source, patch);
      expect(readVerified(plan, f.source, f.store).identity_match).toBe(false);
      expect(f.store.quoteRevision).toBe(0);
    }
  });

  it("does not infer a position, guess an opinion or promote a party submission", async () => {
    const { source, store } = await fixture(body + "\nהשופט ב׳ לדוגמה (בדעת מיעוט):\n" + paragraph);
    expect(readVerified({ ...plan, paragraphs: undefined }, source, store).excerpts).toEqual([]);
    expect(readVerified(plan, source, store)).toMatchObject({ identity_match: true, excerpts: [], missing: [3, 9] });
    expect(store.quoteRevision).toBe(0);
    expect(readVerified({ ...plan, paragraphs: [2] }, source, store).excerpts[0].role).toBe("argument");
  });

  it("bounds excerpts and context without changing canonical text or silently hiding truncation", async () => {
    const { source, store } = await fixture(body.replace(paragraph, paragraph + " המשך הפסקה.".repeat(200)));
    const [excerpt] = readVerified(plan, source, store).excerpts;
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(900);
    expect(excerpt.following.length).toBeLessThanOrEqual(120);
    expect(source.extracted_text).toContain(excerpt.context + excerpt.text + excerpt.following);
  });

  it("exposes an incomplete document, preserves both positions and never derives a date from a partial PDF", async () => {
    const { source, store } = await fixture();
    source.pdf_extraction = { last_page: 1, total_pages: 4 };
    expect(readVerified({ ...plan, date: "2024-01-01" }, source, store).identity_match).toBe(false);
    const read = readVerified({ ...plan, paragraphs: [3, 2] }, source, store);
    expect(read).toMatchObject({ partial_document: true, missing: [], excerpts: [
      { paragraph: 3, role: "reasoning" }, { paragraph: 2, role: "argument" },
    ] });
    expect(read.excerpts.every(e => store.quote(e.quote_id!)?.source_id === source.source_id)).toBe(true);
  });

  it("does not manufacture a handle for a short excerpt", async () => {
    const { source, store } = await fixture();
    const [short] = readVerified({ ...plan, paragraphs: [4] }, source, store).excerpts;
    expect(short.text).toContain("ההמשך המפורש");
    expect(short.quote_id).toBeUndefined();
    expect(store.quoteRevision).toBe(0);
  });
});
