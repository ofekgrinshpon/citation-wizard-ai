// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore";
import { QUOTE_LIMITS } from "../../supabase/functions/legal-research-v2/evidence/quotable";
import { lookupBodyProvision, servePassages } from "../../supabase/functions/legal-research-v2/tools/designBRead";
import { runFetch } from "../../supabase/functions/legal-research-v2/tools/fetch";

async function fixture(raw: string) {
  const store = new EvidenceStore();
  const source = await store.append({
    title: "חוק המדגם", origin: "local_corpus", is_actual_document: true,
    extracted_text: raw, fetch_status: "ok",
  });
  const read = (...locators: string[]) => runFetch(store, new Map(), {
    source_id: source.source_id, passages: locators.map(locator => ({ locator })),
  }, undefined, { designB: true });
  return { source, store, read };
}

describe("Design B statute reader", () => {
  it("uses canonical UTF-16 bounds and never merges adjacent sections, siblings or historic number variants", async () => {
    const item = "(2) בשורה זו מפורט התנאי השני שביקש הקורא לבדוק במסמך הדוגמה.";
    const suffix = "(א1) החריג בהוראה זו הוא עניין נפרד ואין לערבבו עם התנאי הראשון.";
    const section = "25יד. דוגמה (א) הוראות (1) דרישה ראשונה; " + item + " " + suffix;
    const { store, source, read } = await fixture(
      "📚   חוק המדגם\r\n\u200fהפניה לסעיף 25יד(א)(2). 25י. הקדמה. " + section + " 25טו. כלל אחר.",
    );
    const out = await read("סעיף 25יד (א) (2)", "25יד(א1)", "25יד");
    expect(out.exact_source_text?.map(q => q.text)).toEqual([item, suffix, section]);
    expect(out.exact_source_text?.[0].locator).toBe("סעיף 25יד(א)(2)");
    for (const row of out.passage_reads!) {
      expect(row.status).toBe("found");
      expect(source.extracted_text.slice(row.start, row.end)).toBe(store.quote(row.quote_id!)?.text);
    }
    expect(out.temporal_validity).toBe("unverified");
  });

  it("does not make a section out of an inline reference, a list, a footer or the wrong nested path", async () => {
    const { store, read } = await fixture(
      "חוק המדגם 1. לפי סעיף 14. אלה כל אלה: 2. דבר ראשון; 3. דבר שני. 5. מתווה (א) (1) תוכן. " +
      "תוספת ראשונה (סעיף 1) 6. סדר חדש שאינו שייך לחוק הראשי.",
    );
    for (const group of [["14", "2", "6"], ["5(1)", "5(ב)(1)"]]) {
      expect((await read(...group)).passage_reads?.map(r => r.status)).toEqual(group.map(() => "not_found"));
    }
    expect((await read("5(א)(1)(א)")).passage_reads?.[0].status).toBe("unsupported_locator");
    expect(store.servedQuotes()).toEqual([]);
  });

  it("rejects repeated headings, children of repeated markers and ambiguous lists, even with occurrence set", async () => {
    const { store, source } = await fixture(
      "1. דוגמה. 1. דוגמה אחרת. 2. נוסח (א) הקשר (1) פרט. (א) כפל. 3. הוראה (א)(1) אלה: (א) דג; (ב) ציפור.",
    );
    const out = servePassages(store, source, [
      { locator: "1", occurrence: "last" }, { locator: "2(א)(1)", occurrence: "first" }, { locator: "3(ב)" },
    ], false);
    expect(out.passage_reads?.map(r => r.status)).toEqual(["ambiguous", "ambiguous", "ambiguous"]);
    expect(out.exact_source_text).toBeUndefined();
    expect(store.servedQuotes()).toEqual([]);
  });

  it("will not promote a marker after a skipped parent or reject its well-formed equivalent", async () => {
    const item = "(1) נושא זה מפורט בפסקת הדוגמה והפניה שגויה עלולה להוביל לייחוס מוטעה.";
    const { read } = await fixture("5. פרט (א) " + item + " 6. מתווה (א)(1) כאן התיאור שונה כדי להפריד בין שני המקרים שבדוגמה.");
    const out = await read("5(1)", "6(א)(1)");
    expect(out.passage_reads?.map(r => r.status)).toEqual(["ambiguous", "found"]);
    expect(out.exact_source_text?.[0].locator).toBe("סעיף 6(א)(1)");
  });

  it("disambiguates a repeated first child with its own contiguous parent introduction and explicit inner bounds", async () => {
    const same = "(1) השורה הזאת זהה בשני הסעיפים אך נושאי הסעיפים שונים לחלוטין.";
    const intro = "(א) האמור להלן יחול רק במקרה הראשון:";
    const { source, read } = await fixture(
      "7. מסגרת " + intro + " " + same + " (2) תנאי משני. 8. הסדר נפרד (א) חלופה אחרת: " + same,
    );
    const out = await read("7(א)(1)");
    const result = out.passage_reads![0];
    expect(result).toMatchObject({ status: "found", includes_parent_context: true });
    expect(source.extracted_text.slice(result.provision_start, result.provision_end)).toBe(same);
    expect(source.extracted_text.slice(result.start, result.end)).toBe(intro + " " + same);
    expect(out.exact_source_text?.[0]).toMatchObject({ text: intro + " " + same, locator: "סעיף 7(א)(1) עם פתיח" });
  });

  it("never borrows a sibling to pad a short or duplicated passage", async () => {
    const same = "(ב) השורה הזאת זהה בשני הסעיפים אך הנושא שונה בין הסעיפים.";
    const { read, store } = await fixture(
      "1. הוראה (א) קטע אחד. " + same + " 2. הוראה (א) קטע אחר. " + same + " (ג) סוף.",
    );
    const out = await read("1(ב)", "2(ג)");
    expect(out.passage_reads?.map(r => r.status)).toEqual(["ambiguous", "insufficient_context"]);
    expect(store.servedQuotes()).toEqual([]);
  });

  it("marks a long provision as an excerpt and invalidates cached offsets if a continuation introduces a duplicate", async () => {
    const long = "19א1. פירוט " + "דוגמה לפסקה ארוכה. ".repeat(70);
    const { read, source, store } = await fixture(long);
    const first = await read("19א1");
    expect(first.passage_reads?.[0]).toMatchObject({ status: "found", provision_truncated: true });
    const quote = first.exact_source_text![0].text;
    expect(quote.length).toBeLessThanOrEqual(QUOTE_LIMITS.MAX_CHARS);
    expect(long.startsWith(quote)).toBe(true);
    await store.extendBody(source.source_id, "19א1. קטע שהופיע בדף נוסף.");
    expect(lookupBodyProvision(source, "19א1", "")).toBe("ambiguous");
    expect((await read("19א1")).exact_source_text).toBeUndefined();
  });
});
