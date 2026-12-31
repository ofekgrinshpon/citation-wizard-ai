import { describe, expect, it } from "vitest";
import { createD5Catalog, projectD5History } from "../../supabase/functions/legal-research-v2/agent/d5Context.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import type { ChatMessage } from "../../supabase/functions/legal-research-v2/shared/model.ts";

const sentence = "גם אם הדרישה מתקיימת, יש לברר בנפרד את השפעת התנאי הנוסף ואת הנסיבות שבהן הובא לידיעת המבקש.";
const quote = sentence + " " + sentence + " כאן מסתיימת הפסקה הבדויה לצורך הבדיקה.";
async function setup() {
  const store = new EvidenceStore();
  for (const id of [1, 2]) {
    await store.append({
      origin: "web", title: "בדיקה " + id, fetch_status: "ok", url: "https://example.org/" + id,
      is_actual_document: true, extracted_text: "בית המשפט העליון\nעא 123/24\nפסק דין\nהשופט טל (דעת מיעוט):\nדיון והכרעה\n17. " +
        quote + "\n18. " + sentence.repeat(9) + id,
    });
  }
  const [q] = store.serveQuotes("S1", [quote], "מחלוקת");
  const row = { quote_id: q.quote_id, text: q.text, dissent: true, role: "reasoning", locator: "פסקה 17" };
  const payload = { ok: true, source_id: "S1", exact_source_text: [row] };
  return { store, q, row, payload };
}

function exchange(content: string, name = "fetch"): ChatMessage[] {
  return [{ role: "assistant", content: "", tool_calls: [{ id: "same-id", type: "function",
    function: { name, arguments: "{}" } }] }, { role: "tool", tool_call_id: "same-id", content }];
}
const last = exchange('{"ok":true,"pinned":[]}', "pin_quotes");

describe("D5 compact model context", () => {
  it("preserves dissent, identifiers and the original replay while moving old literals to the catalog", async () => {
    const { store, q, payload } = await setup();
    const messages: ChatMessage[] = [{ role: "user", content: JSON.stringify(payload) },
      ...exchange(JSON.stringify(payload)), ...exchange(JSON.stringify(payload))];
    const snapshot = structuredClone(messages);
    const { wire, saved } = projectD5History(messages, store);
    expect(messages).toEqual(snapshot);
    expect(wire[0]).toEqual(snapshot[0]);
    expect(saved).toBeGreaterThan(100);
    expect(wire.slice(-2)).toEqual(snapshot.slice(-2));
    expect(JSON.parse(wire[2].content)).toEqual({ ok: true, source_id: "S1", in_catalog: true,
      exact_source_text: [{ quote_id: q.quote_id, dissent: true, role: "reasoning", locator: "פסקה 17" }] });
    const catalog = createD5Catalog();
    expect(catalog(store, new Set([q.quote_id]))).toBe("");
    const short = catalog(store, new Set());
    expect(short).toContain("דעת מיעוט");
    expect(short).toContain("פסקה 17");
    expect(short).not.toContain(quote);
    expect(store.pinQuotes([q.quote_id])).toBe(true);
    expect(catalog(store, new Set())).toContain(quote);
    expect(store.quote(q.quote_id)).toEqual(q);
  });

  it("leaves mismatches, incomplete reads, private outputs, failed locators and unknown tools intact", async () => {
    const { store, row, payload } = await setup();
    const variants = [{ ...payload, source_id: "S2" }, { ...payload, ok: false }, { ...payload, private_data: true },
      { ...payload, section_found: false }, { ...payload, authority_binding_withheld: true },
      { ...payload, exact_source_text: [row, { ...row, text: quote + "!" }] }];
    const old = JSON.stringify(payload);
    const messages = [...variants.flatMap(v => exchange(JSON.stringify(v))), ...exchange(old.slice(0, -1)),
      ...exchange(old, "other"), ...last];
    expect(projectD5History(messages, store)).toEqual({ wire: messages, saved: 0 });
    store.serveQuotes("S1", Array.from({ length: 25 }, (_, n) => String(n) + sentence));
    expect(store.quote(row.quote_id)).toBeNull();
    expect(projectD5History([...exchange(old), ...last], store).saved).toBe(0);
  });

  it("keeps candidate discovery separate even when the provider reuses call ids", async () => {
    const { store, q } = await setup();
    const candidate = { result_id: "R1", title: "בדיקה", possible_docket: "123/24", url: "https://example.org/1" };
    const answer = JSON.stringify({ results: [{ ...candidate, snippet: quote }] });
    const history = [...exchange(answer, "search"), ...exchange(answer, "raw_web_search")];
    const { wire } = projectD5History(history, store);
    expect(JSON.parse(wire[1].content)).toEqual({ results: [candidate] });
    expect(wire[3].content).toBe(answer);
    expect(store.servedQuotes()).toEqual([q]);
  });
});
