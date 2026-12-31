import { describe, expect, it } from "vitest";
import { d6ToolSpec, resolveTurnRead } from "../../supabase/functions/legal-research-v2/agent/d6Reads.ts";
import { EvidenceStore } from "../../supabase/functions/legal-research-v2/evidence/evidenceStore.ts";
import type { ChatMessage, ToolSpec } from "../../supabase/functions/legal-research-v2/shared/model.ts";

const read = { same_turn_result: "R1", locator: "2" };
const map = new Map([["R1", { result_id: "R1", title: "First", origin: "web" }]]);
async function fixture() {
  const store = new EvidenceStore();
  await store.append({ origin: "web", is_actual_document: true, fetch_status: "ok",
    title: "Fixture", extracted_text: "Synthetic source with two different sections." });
  const exchange = (input = {}, output = {}, name = "fetch", id = "read"): ChatMessage[] => [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function",
      function: { name, arguments: JSON.stringify({ result_id: "R1", ...input }) } }] },
    { role: "tool", tool_call_id: id, content: JSON.stringify({ source_id: "S1", ok: true, is_actual_document: true, ...output }) },
  ];
  return { exchange, store };
}

describe("same-turn follow-up capability", () => {
  it("preserves all existing tool options and requires no new field", () => {
    const spec: ToolSpec = { name: "fetch", description: "original",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: [] } };
    const snapshot = structuredClone(spec);
    expect(d6ToolSpec(spec)).toMatchObject(snapshot);
    expect(d6ToolSpec(spec).parameters.properties).toHaveProperty("same_turn_result");
    expect(spec).toEqual(snapshot);
    const search = { ...spec, name: "search" };
    expect(d6ToolSpec(search)).toBe(search);
  });

  it("keeps the original call and only resolves an earlier successful body from this same batch", async () => {
    const { exchange, store } = await fixture();
    const messages = exchange();
    const snapshot = structuredClone(messages);
    expect(resolveTurnRead(read, messages, 0, map, store)).toEqual({ source_id: "S1", locator: "2" });
    expect(messages).toEqual(snapshot);
    expect(resolveTurnRead(read, [messages[0]], 0, map, store)).toBeNull();
    expect(resolveTurnRead(read, [...messages, messages[0]], 2, map, store)).toBeNull();
    expect(resolveTurnRead(read, messages, 0, new Map(), store)).toBeNull();
    expect(resolveTurnRead(read, exchange({}, {}, "search"), 0, map, store)).toBeNull();
    expect(resolveTurnRead(read, [messages[0], { ...messages[1], tool_call_id: "other" }], 0, map, store)).toBeNull();
    expect(resolveTurnRead(read, [messages[0], { ...messages[1], content: "{" }], 0, map, store)).toBeNull();
    const [next, reply] = exchange({}, {}, "fetch", "read-again");
    const both = { ...messages[0], tool_calls: [...messages[0].tool_calls!, ...next.tool_calls!] };
    expect(resolveTurnRead(read, [both, messages[1], reply], 0, map, store)).toBeNull();
  });

  it("rejects all network, recovery, retargeting and unknown hints, including a conflicting parent", async () => {
    const { exchange, store } = await fixture();
    for (const override of [{ want: "later_pages" }, { want: "pdf_page_range" }, { url: "https://example.org" },
      { source_id: "S1" }, { result_id: "R1" }, { refetch_reason: "retry" }, { find: ["x"] },
      { locator: "" }, { query: false }, { same_turn_result: "R2" }, { recover_same_work: true },
      { expected_identity: { docket: "abc" } }, { same_turn_result: 1 }]) {
      expect(resolveTurnRead({ ...read, ...override }, exchange(), 0, map, store)).toBeNull();
    }
    for (const parent of [{ url: "https://example.org" }, { source_id: "S2" }, { result_id: "R2" }]) {
      expect(resolveTurnRead(read, exchange(parent), 0, map, store)).toBeNull();
    }
    for (const reply of [{ ok: false }, { source_id: "S2" }, { private_data: true }, { authority_reuse: true },
      { expected_identity_conflict: true }, { same_work_recovered: true }, { authority_binding_withheld: true },
      { authority_identity_corroborated: false }, { is_actual_document: false }]) {
      expect(resolveTurnRead(read, exchange({}, reply), 0, map, store)).toBeNull();
    }
    store.get("S1")!.origin = "user_document";
    expect(resolveTurnRead(read, exchange(), 0, map, store)).toBeNull();
  });
});
