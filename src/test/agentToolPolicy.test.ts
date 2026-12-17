import { describe, expect, it } from "vitest";
import { checkResearchAction, permittedTool } from "../../supabase/functions/legal-research-v2/agent/planTools";
import type { Intake, SearchResult } from "../../supabase/functions/legal-research-v2/types";

const intake = {
  docket_obligations: [],
  attachment_manifest: [{ source_id: "S1" }],
  task_plan: { external_search: true, document_scope: "full", public_terms: ["לקוחה פרטית"] },
} as unknown as Intake;
const found = new Map<string, SearchResult>();
const action = (name: string, args: Record<string, unknown>, input: Intake = intake) =>
  checkResearchAction(input, name, args, found);

describe("research capabilities", () => {
  it("keeps document tools and blocks discovery on replay as well as declaration", () => {
    const local = { ...intake, task_plan: { ...intake.task_plan!, external_search: false } };
    for (const tool of ["search", "raw_web_search", "fetch", "lookup_authority", "acquire_authority"]) {
      expect(permittedTool(local, tool)).toBe(false);
      expect(action(tool, {}, local)).toBe("tool_outside_plan");
    }
    for (const tool of ["map_document", "read_range", "find_in_document"]) {
      expect(action(tool, {}, local)).toBe(null);
      expect(permittedTool({} as Intake, tool)).toBe(false);
    }
  });
  it("allows general law and result handles but rejects arbitrary URLs or filters", () => {
    expect(action("search", { query: "פסיקה הפרת חוזה", scope: "official" })).toBe(null);
    expect(action("fetch", { result_id: "R1" })).toBe(null);
    expect(action("fetch", { result_id: "R1", url: "https://example.org/a" })).toBe("use_result_id");
    expect(action("raw_web_search", { query: "חוק", domain_filter: ["example.org"] })).toBe("omit_domain_filter");
  });
  it("does not trust planner terms, copied IDs or hidden lookup hints", () => {
    for (const query of ["לקוחה פרטית", "123 456 789", "12345-01-24", "name@example.org"]) {
      expect(action("search", { query })).toBe("public_legal_terms_only");
    }
    expect(action("lookup_authority", { statute: "חוק", title_hint: "לקוחה פרטית" })).toBe("public_legal_terms_only");
    const publicResults = new Map([["R1", { possible_docket: "12345-01-24" } as SearchResult]]);
    expect(checkResearchAction(intake, "lookup_authority", { docket: "12345-01-24" }, publicResults)).toBe(null);
  });
  it("preserves ordinary docket search while screening personal identifiers", () => {
    const ordinary = { docket_obligations: [] } as unknown as Intake;
    expect(action("search", { query: "עניין פלוני 12345-01-24" }, ordinary)).toBe(null);
    expect(action("search", { query: "טלפון 050-1234567" }, ordinary)).toBe("public_legal_terms_only");
  });
});

describe("local corpus capability", () => {
  const local: Intake = { ...intake, task_plan: {
    ...intake.task_plan!, external_search: false, search_scope: "corpus",
  } };
  const record: SearchResult = {
    result_id: "R1", title: "פסק דין", origin: "corpus", candidate_kind: "local_document",
    local_document_id: "86cbfc79-b34a-48bc-875e-396c775a9608",
  };
  const results = new Map([[record.result_id, record]]);
  const store = new Map([
    ["S1", { source_id: "S1", origin: "local_corpus", fetch_status: "ok" as const, is_actual_document: true }],
    ["S2", { source_id: "S2", origin: "web", fetch_status: "ok" as const, is_actual_document: true }],
  ]);
  it("requires explicit local scope, including when resuming tool calls", () => {
    expect(action("search", { query: "פרשנות הלכת אפרופים", scope: "corpus" }, local)).toBe(null);
    for (const scope of [undefined, "web", "official", "academic", ["corpus"]]) {
      expect(action("search", { query: "דין", scope }, local)).toBe("corpus_scope_required");
    }
    for (const name of ["raw_web_search", "lookup_authority", "acquire_authority"]) {
      expect(permittedTool(local, name)).toBe(false);
      expect(action(name, { scope: "corpus" }, local)).toBe("tool_outside_plan");
    }
  });
  it("accepts local discovery and stored body handles without URL, PDF or refetch fallbacks", () => {
    const check = (args: Record<string, unknown>) => checkResearchAction(local, "fetch", args, results, store);
    expect(check({ result_id: "R1" })).toBe(null);
    expect(check({ source_id: "S1", query: "סעיף 1" })).toBe(null);
    for (const args of [
      { result_id: "R2" }, { source_id: "S2" }, { source_id: "S1", result_id: "R1" },
      { result_id: "R1", local_document_id: record.local_document_id }, { local_document_id: record.local_document_id },
      { result_id: "R1", url: "https://example.org" }, { source_id: "S1", want: "later_pages" },
      { source_id: "S1", want: "pdf_page_range" }, { source_id: "S1", refetch_reason: "copy" },
    ]) expect(check(args)).toBe("corpus_handle_required");
  });
  it("rejects corrupted, foreign and URL-only checkpoint records", () => {
    for (const altered of [{ local_document_id: "bad" }, { origin: "web" }, { result_id: "other" },
      { local_document_id: undefined, url: "https://example.org/doc" }]) {
      const restored = new Map([["R1", { ...record, ...altered }]]);
      expect(checkResearchAction(local, "fetch", { result_id: "R1" }, restored)).toBe("corpus_handle_required");
    }
  });
});
