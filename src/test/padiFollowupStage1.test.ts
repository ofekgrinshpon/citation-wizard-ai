/**
 * An offline request through the real citation-chat handler. Search and formatter
 * are deliberately independent: a formatter may ignore a corrected prompt.
 * All search responses and URLs are simulated.
 */
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";
import { posix } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEnginePromptHint } from "@/lib/citationValidation";

const dir = "../../supabase/functions/citation-chat";
const source = readFileSync("supabase/functions/citation-chat/index.ts", "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

// Resolve the real static imports using Vite. Keep Deno, database and model
// boundaries at the entrypoint simulated; unknown imports fail explicitly.
const imports = import.meta.glob([
  "../../supabase/functions/citation-chat/*.ts",
  "../../supabase/functions/_shared/*.ts",
  "../../supabase/functions/_shared/citationPure/*.ts",
  "../../supabase/functions/_shared/israeliLaw/*.ts",
  "!**/*.test.ts",
]);
const modules = new Map<string, unknown>();
beforeAll(async () => {
  for (const entry of ts.preProcessFile(source).importedFiles) {
    const name = entry.fileName;
    if (!name.startsWith(".") || name === "../_shared/costTelemetry.ts") continue;
    const load = imports[posix.join(dir, name)];
    if (!load) throw new Error("Unexpected local handler import: " + name);
    modules.set(name, await load());
  }
});
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("TextEncoder", TextEncoder);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network use is forbidden"); }));
});
afterEach(() => {
  try { expect(fetch).not.toHaveBeenCalled(); }
  finally { vi.unstubAllGlobals(); }
});

const query = 'ע"א 158/77 רבינאי';
const caption = 'מן השקד בע"מ (בפירוק)';
const alternate = 'חברת מן שקד בע"מ (בפירוק)';
const cite = (party: string, page: number) => `ע"א 158/77 רבינאי נ' ${party}, פ"ד לג(2) ${page} (1979).`;
const first = cite(caption, 283);
const rival = cite(alternate, 281);
const url = "https://www.nevo.co.il/case/158-77";
type Handler = (req: Request) => Promise<Response>;
type Options = {
  disabled?: boolean;
  initial?: string;
  follow?: string;
  untrusted?: boolean;
  retry?: string[];
};
async function run(opts: Options = {}) {
  const raw = query;
  const draft = first;
  const stages: string[] = [];
  const candidate = {
    found: true, party1: "רבינאי", party2: caption, isPublished: true,
    padi_volume: "לג", padi_part: "2", padi_page: "283", year: "1979",
    date: "", court: "בית המשפט העליון", confidence: "high",
  };
  const trackedFetch = async (_url: string, _init: RequestInit, meta: { stage: string }) => {
    stages.push(meta.stage);
    const party = meta.stage.startsWith("unspecified_x_");
    const snippets = party ? [opts.follow ?? rival] : meta.stage === "case_publication_check"
      ? opts.retry ?? [] : [opts.initial ?? first];
    const rows = snippets.map(snippet => ({
      title: query, url: party && opts.untrusted ? "https://example.org/case/158-77" : url, snippet,
    }));
    const content = meta.stage === "formatter" ? draft : JSON.stringify(candidate);
    return Response.json({ choices: [{ message: { content } }], citations: rows.map(r => r.url), search_results: rows });
  };
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    const data = name === "begin_citation_request"
      ? { ok: true, execute: true, status: "in_progress", request_id: args._request_id, retry_of_request_id: null, attempt_token: "fixture" }
      : name === "finish_citation_request"
        ? { ok: true, status: args._outcome, result_stored: true }
        : { ok: true };
    return { data, error: null };
  });
  const empty = {
    select: () => empty, eq: () => empty, or: () => empty, abortSignal: () => empty,
    limit: async () => ({ data: [] }), maybeSingle: async () => ({ data: null, error: null }),
  };
  const db = { auth: { getClaims: async () => ({ data: { claims: { sub: "offline" } } }) }, rpc, from: () => empty };
  let handle!: Handler;
  const registry = new Map(modules);
  registry.set("../_shared/costTelemetry.ts", {
    trackedFetch, withCostTelemetry: (_name: string, fn: () => unknown) => fn(),
    setTelemetryFromBody: vi.fn(), recordZeroWork: vi.fn(),
  });
  registry.set("https://deno.land/std@0.168.0/http/server.ts", { serve: (fn: Handler) => { handle = fn; } });
  registry.set("npm:@supabase/supabase-js@2.117.2", { createClient: () => db });
  const env: Record<string, string> = {
    SUPABASE_URL: "https://offline.invalid", SUPABASE_SERVICE_ROLE_KEY: "mock", SUPABASE_ANON_KEY: "mock",
    PERPLEXITY_API_KEY: "mock", LOVABLE_API_KEY: "mock",
    ...(opts.disabled ? { CITATION_PADI_PAGE_CONFLICT: "off" } : {}),
  };
  runInNewContext(compiled, {
    exports: {}, require: (key: string) => {
      if (!registry.has(key)) throw new Error("Unexpected handler dependency: " + key);
      return registry.get(key);
    },
    Deno: { env: { get: (key: string) => env[key] } },
    Request, Response, URL, Headers, TextEncoder, crypto: webcrypto, fetch,
    AbortController, AbortSignal, setTimeout, clearTimeout,
    console: { log: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
  const message = "[סיווג אוטומטי: פסיקה (מאגר)]\n" + buildEnginePromptHint("case_law_database") + raw.trim();
  const response = await handle(new Request("https://offline.invalid/citation-chat", {
    method: "POST", headers: { Authorization: "Bearer offline", "Content-Type": "application/json" },
    body: JSON.stringify({
      citationRequestVersion: 3, requestId: "offline-case-0001",
      messages: [{ role: "user", content: message }], rawInput: raw,
    }),
  }));
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.recoveryAvailability).toBe("available");
  const claims = rpc.mock.calls.filter(([name]) => name === "begin_citation_request");
  const settlements = rpc.mock.calls.filter(([name]) => name === "finish_citation_request");
  expect(claims).toHaveLength(1);
  expect(settlements).toHaveLength(1);
  expect(settlements[0][1]).toMatchObject({ _outcome: "succeeded", _result: { content: body.content } });
  return { output: String(body.content), stages };
}

describe("Typed reporter page conflicts in the full handler", () => {
  const regular = ["case_retrieval_tier1", "unspecified_x_tier1", "formatter"];
  it("retains a contradiction from a party lookup without another search", async () => {
    const old = await run({ disabled: true });
    const current = await run();
    expect(old.output).toBe(first);
    expect(current.output).toContain("סותרים");
    expect(current.output).not.toMatch(/281|283/);
    expect(old.stages).toEqual(regular);
    expect(current.stages).toEqual(old.stages);
  });
  it.each([
    ["same page, different spelling", cite(alternate, 283)],
    ["same page, pinpoint", cite(alternate, 283).replace("283 (", "283, 284 (")],
    ["different proceeding", rival.replace('ע"א', 'רע"א')],
    ["different docket", rival.replace("158/77", "159/77")],
    ["different issue", rival.replace("(2)", "(3)")],
    ["different volume", rival.replace("לג", "לד")],
    ["different year", rival.replace("1979", "1980")],
    ["incomplete citation", rival.replace("(1979)", "")],
  ])("keeps the initial verified page for a party result with %s", async (_, follow) => {
    const current = await run({ follow });
    expect(current.output).toBe(first);
    expect(current.stages).toEqual(regular);
  });
  it("does not trust a party result from an unrelated host", async () => {
    const current = await run({ untrusted: true });
    expect(current.output).toBe(first);
    expect(current.stages).toEqual(regular);
  });
  it("separates decisions with distinct explicit dates", async () => {
    const current = await run({
      initial: first.replace("(1979)", "(1.1.1979)"),
      follow: rival.replace("(1979)", "(2.1.1979)"),
    });
    expect(current.output).toBe(first);
    expect(current.stages).toEqual(regular);
  });
  it("does not promote a publication present only in the party result", async () => {
    const opts = { initial: query + " נ' " + caption, follow: first };
    const current = await run(opts);
    expect(current).toEqual(await run({ ...opts, disabled: true }));
    expect(current.output).toContain("לא אומתו");
    expect(current.output).not.toContain("283");
    expect(current.stages).toEqual([...regular.slice(0, 2), "case_publication_check", "formatter"]);
  });
  it("checks the party result against a later publication verification", async () => {
    const opts = { initial: query + " נ' " + caption, retry: [first] };
    const current = await run(opts);
    const old = await run({ ...opts, disabled: true });
    expect(old.output).toBe(first);
    expect(current.output).toContain("סותרים");
    expect(current.stages).toEqual(old.stages);
    expect(current.stages).toEqual([...regular.slice(0, 2), "case_publication_check", "formatter"]);
  });
});
