import { describe, expect, it } from "vitest";
import { parseHebrewBookReply } from "../../supabase/functions/_shared/citationPure/hebrewBookReply";

// Synthetic reproductions of the failure class. No provider reply is retained.
const record = {
  found: true, author: "יצחק זמיר", bookTitle: "הסמכות המינהלית: כרך א — המינהל הציבורי",
  edition: "מהדורה שנייה מורחבת", year: 2010, hebrewYear: 'התש"ע', volumes: 4,
  publisher: "נבו", isInstitutional: false,
};
const flat = JSON.stringify(record);
const nested = JSON.stringify({ ...record, details: { sources: [{ year: 1996 }] } });

describe("Hebrew book proposal parsing", () => {
  it("keeps existing flat values including the Hebrew quote", () => {
    expect(parseHebrewBookReply(flat)).toMatchObject(record);
    expect(parseHebrewBookReply(JSON.stringify({ ...record, year: "2010" }))).toMatchObject({ year: "2010" });
  });
  it("retains an explicit negative result", () => {
    expect(parseHebrewBookReply('{"found":false,"bookTitle":"irrelevant"}')).toEqual({ found: false });
  });
  it("recovers the outer object when the old first-close rule truncated a structured reply", () => {
    const truncated = nested.match(/\{[\s\S]*?\}/)![0];
    expect(() => JSON.parse(truncated)).toThrow();
    const result = parseHebrewBookReply(nested);
    expect(result).toMatchObject(record);
    expect(result).not.toHaveProperty("details");
  });
  it("keeps escaped quotes and braces in title strings", () => {
    const bookTitle = 'מבחן } { "כותרת" \\ כרך א';
    expect(parseHebrewBookReply(JSON.stringify({ ...record, bookTitle }))).toMatchObject({ ...record, bookTitle });
  });
  it("ignores a nested candidate list as proof of a missing year", () => {
    const encoded = JSON.stringify({ ...record, year: null, candidates: [record] });
    const result = parseHebrewBookReply(encoded);
    expect(result).toMatchObject({ found: true, year: "" });
    expect(result).not.toHaveProperty("candidates");
  });
  it("does not pass a structured optional volume field to the formatter", () => {
    const result = parseHebrewBookReply(JSON.stringify({ ...record, volumes: [{ year: 1996, n: 2 }] }));
    expect(result).toMatchObject({ volumes: "", year: 2010 });
  });
  it.each([
    ["markdown", '~~~json\n' + nested + '\n~~~'],
    ["code fence", '\x60\x60\x60json\n' + nested + '\n\x60\x60\x60'],
    ["citation links", "[2] " + nested + " [3][4]"],
    ["prose", "תשובה:\n" + nested + "\nמקור"],
    ["BOM", "\uFEFF" + nested],
  ])("handles a single object with %s", (_label, text) => {
    expect(parseHebrewBookReply(text)).toMatchObject(record);
  });
  it.each([
    ["truncated outer object", '{"data":' + flat],
    ["isolated child record", '{"record":' + flat + '}'],
    ["array of alternatives", "[" + flat + "]"],
    ["two objects", flat + "\n" + flat.replace("2010", "2011")],
    ["invalid trailing opening brace", flat + " {"],
    ["invalid initial closing brace", "}" + flat],
    ["duplicate year", flat.replace('"year":2010', '"year":2010,"year":2011')],
    ["escaped duplicate", flat.replace('"year":2010', '"year":2010,"y\\u0065ar":2011')],
    ["duplicate identity", flat.replace('"found":true', '"found":false,"found":true')],
    ["unsupported top-level key", flat.replace('{"found"', '{"__proto__":{},"found"')],
    ["missing value", '{"found":true,"bookTitle":}'],
    ["damaged escape", flat.replace("נבו", "\\q")],
    ["oversized output", flat + " ".repeat(65536)],
    ["excessive nesting", flat.slice(0, -1) + ',"a":' + "[".repeat(25) + "0" + "]".repeat(25) + "}"],
  ])("rejects %s", (_label, text) => {
    expect(parseHebrewBookReply(text)).toBeNull();
  });
  it.each([
    ["found", "false"], ["author", ["מחבר"]], ["year", { value: 2010 }], ["year", "2010 או 2011"],
    ["bookTitle", true], ["bookTitle", ""], ["edition", {}], ["author", "מחבר\nשנה לועזית: 1996"],
    ["publisher", true], ["journalName", []], ["isInstitutional", "false"], ["translator", "a".repeat(1025)],
  ])("rejects a malformed field %s", (field, value) => {
    expect(parseHebrewBookReply(JSON.stringify({ ...record, [field as string]: value }))).toBeNull();
  });
});
