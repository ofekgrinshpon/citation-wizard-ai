import { describe, expect, it } from "vitest";
import { createD5Catalog, projectD5History } from "../../supabase/functions/legal-research-v2/agent/d5Context.ts";
import { createD7Catalog, projectD7History } from "../../supabase/functions/legal-research-v2/agent/d7Context.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import type { ChatMessage } from "../../supabase/functions/legal-research-v2/shared/model.ts";

const sentence = "גם אם הדרישה מתקיימת, יש לברר בנפרד את השפעת התנאי הנוסף ואת הנסיבות שבהן הובא לידיעת המבקש.";
const excerpts = Array.from({ length: 12 }, (_, i) => "קטע " + i + ". " + sentence.repeat(3));
excerpts[3] = "נימוק משותף לשני הקטעים לצורך בדיקת פתיחה זהה באורך ניכר. " + excerpts[3];
excerpts[4] = "נימוק משותף לשני הקטעים לצורך בדיקת פתיחה זהה באורך ניכר. " + excerpts[4];

async function setup() {
  const store = new EvidenceStore();
  for (const id of [1, 2]) {
    await store.append({
      origin: "web", title: "בדיקה " + id, fetch_status: "ok", url: "https://example.org/" + id,
      is_actual_document: true, extracted_text: "בית המשפט העליון\nעא 123/24\nפסק דין\nהשופט טל (דעת מיעוט):\nדיון והכרעה\n" +
        excerpts.map((text, i) => (17 + i) + ". " + text).join("\n"),
    });
  }
  const quotes = store.serveQuotes("S1", excerpts, "מחלוקת");
  return { store, quotes };
}

function turn(tool: string, content: string, digest?: string): ChatMessage[] {
  return [{ role: "assistant", content: "", tool_calls: [{ id: "call", type: "function",
    function: { name: tool, arguments: "{}" } }] }, { role: "tool", tool_call_id: "call", content, digest }];
}
const last = turn("pin_quotes", '{"ok":true,"pinned":[]}');

describe("D7 replay projection", () => {
  it("shrinks older same-run repeats, retaining exact recovery, current messages and checkpoint data", async () => {
    const { store, quotes } = await setup();
    const row = { quote_id: quotes[0].quote_id, text: quotes[0].text, role: "reasoning", dissent: true, locator: "פסקה 17" };
    const body = JSON.stringify({ already_read: true, no_new_evidence: true, source_id: "S1", exact_source_text: [row] });
    const messages: ChatMessage[] = [{ role: "user", content: body }, ...turn("fetch", body), ...turn("fetch", body)];
    const before = structuredClone(messages);
    const state = structuredClone(store.toJSON());
    const projected = projectD7History(messages, store);
    expect(projected.d7Saved).toBeGreaterThan(200);
    expect(projected.saved).toBe(body.length - projected.wire[2].content.length);
    expect(projected.wire[0]).toEqual(before[0]);
    expect(projected.wire.slice(-2)).toEqual(before.slice(-2));
    expect(JSON.parse(projected.wire[2].content)).toMatchObject({ in_catalog: true, no_new_evidence: true,
      exact_source_text: [{ quote_id: row.quote_id, role: row.role, locator: row.locator, dissent: true }] });
    expect(projected.wire[2].content).not.toContain(row.text);
    expect(projectD7History(before, EvidenceStore.fromJSON(state))).toEqual(projected);
    expect(messages).toEqual(before);
    expect(store.toJSON()).toEqual(state);
  });

  it("does not mistake a failed locator, mismatched literal, unknown tool or evicted quote for a repeat", async () => {
    const { store, quotes } = await setup();
    const row = { quote_id: quotes[0].quote_id, text: quotes[0].text };
    const d = { already_read: true, no_new_evidence: true, source_id: "S1", exact_source_text: [row] };
    const variants = [{ ...d, section_found: false }, { ...d, source_id: "S2" }, { ...d, private_data: true },
      { ...d, authority_binding_withheld: true }, { ...d, expected_identity_conflict: true },
      { ...d, exact_source_text: [row, { ...row, text: row.text + "!" }] }];
    const content = JSON.stringify(d);
    const messages = [...variants.flatMap(v => turn("fetch", JSON.stringify(v))), ...turn("other", content),
      ...turn("fetch", content.slice(0, -1)), ...last];
    expect(projectD7History(messages, store)).toEqual({ wire: messages, saved: 0, d7Saved: 0 });
    store.serveQuotes("S1", Array.from({ length: 25 }, (_, n) => String(n) + sentence));
    expect(store.quote(row.quote_id)).toBeNull();
    expect(projectD7History([...turn("fetch", content), ...last], store).saved).toBe(0);
  });

  it("matches compacted success digests to their own assistant call, never a snippet or bare JSON", async () => {
    const { store } = await setup();
    const read = JSON.stringify({ tool: "fetch", summary: "already_read S1" });
    const search = JSON.stringify({ tool: "search", summary: "scope=web results=3" });
    const raw = JSON.stringify({ tool: "raw_web_search", summary: "raw_web results=9" });
    const retained = [
      ...turn("fetch", read), ...turn("search", read, read),
      ...["failed: section_not_found", "already_read S9", "already_read S1 untrusted"].flatMap(summary => {
        const d = JSON.stringify({ tool: "fetch", summary });
        return turn("fetch", d, d);
      }),
      ...turn("fetch", read, read),
    ];
    const history = [...turn("fetch", read, read), ...turn("search", search, search),
      ...turn("raw_web_search", raw, raw), ...retained];
    const { wire, saved, d7Saved } = projectD7History(history, store);
    expect(wire.slice(6)).toEqual(retained);
    expect(wire.filter(m => m.role === "tool").slice(0, 3).map(m => JSON.parse(m.content)))
      .toEqual([{ summary: "already_read S1" }, { summary: "scope=web results=3" }, { summary: "raw_web results=9" }]);
    expect(saved).toBeGreaterThan(0);
    expect(saved).toBe(projectD5History(history, store).saved + d7Saved);
  });

  it("saves only preview characters, preserving ambiguous openings, pins, locators, roles and every handle", async () => {
    const { store, quotes } = await setup();
    store.pinQuotes([quotes[1].quote_id]);
    const visible = new Set([quotes[2].quote_id]);
    const before = structuredClone(store.toJSON());
    let saved = 0;
    const catalog = createD7Catalog(n => saved += n);
    const projected = catalog(store, visible);
    expect(saved).toBeGreaterThan(100);
    expect(createD5Catalog()(store, visible).length - projected.length).toBe(saved);
    expect(projected).toContain("פסקה 17");
    expect(projected).toContain("reasoning");
    expect(projected).toContain("דעת מיעוט");
    expect(projected).toContain(quotes[1].text);
    expect(projected).not.toContain(quotes[2].quote_id + " | ");
    for (const q of quotes) if (!visible.has(q.quote_id)) expect(projected).toContain(q.quote_id + " | ");
    for (const i of [3, 4, 10, 11]) expect(projected).toContain(quotes[i].text.slice(0, 80));
    expect(store.toJSON()).toEqual(before);
    const resumed = EvidenceStore.fromJSON(before);
    expect(catalog(resumed, visible)).toBe(projected);
    expect(resumed.pinQuotes([quotes[0].quote_id])).toBe(true);
    expect(catalog(resumed, visible)).toContain(quotes[0].text);
    expect(catalog(resumed, visible)).not.toContain(quotes[1].text);
  });

  it("rebuilds location hints for a changed document and excludes private sources even after resume", async () => {
    const { store } = await setup();
    const catalog = createD7Catalog();
    expect(catalog(store, new Set())).toContain("פסקה 17");
    const state = structuredClone(store.toJSON());
    state.sources[0].extracted_text = state.sources[0].extracted_text.replace("17. ", "88. ");
    const after = catalog(EvidenceStore.fromJSON(state), new Set());
    expect(after).toContain("פסקה 88");
    expect(after).not.toContain("פסקה 17");
    state.sources[0].origin = "user_document";
    expect(catalog(EvidenceStore.fromJSON(state), new Set())).toBe("");
  });
});

it("shares an archived range only after a matched complete success for the same public source", async () => {
  const { store } = await setup();
  const archived = (id: string, part: string, count: number, ok = true, extra = {}) => {
    const full = JSON.stringify({ tool: "fetch", source_id: id, section_found: ok, section_requested: part,
      section_coverage: { first: "1", last: String(count), count }, ...extra });
    return turn("fetch", full, full);
  };
  const messages = [
    ...archived("S1","2",8), ...archived("S1","3",8), ...archived("S1","9",8,false),
    ...archived("S1","4",10), ...archived("S2","5",8), ...archived("S1","6",8,true,{ conflict: true }),
    ...archived("S1","7",8),
  ];
  const { wire } = projectD7History(messages, store);
  const expected = structuredClone(messages);
  expected[3].content = JSON.stringify({ source_id: "S1", section_found: true, section_requested: "3" });
  expect(wire).toEqual(expected);
});
