import { enrollAdminResearch } from "../../supabase/functions/legal-research-v2/beta/d4Pilot.ts";
import { compactPilot, isResearchVariant } from "../../supabase/functions/legal-research-v2/agent/autonomy.ts";
import { assertD4Scope } from "../../supabase/functions/legal-research-v2/verification/externalAudit.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { localCorpusOnly, restrictsExternalSearch } from "../../supabase/functions/legal-research-v2/beta/taskPlan";
import { assistantAccess } from "../../supabase/functions/legal-research-v2/beta/adminAccess";
import { ownedAttachments } from "../../supabase/functions/legal-research-v2/beta/ownedAttachments";
import { ORDINARY_RESEARCH_MODEL, ORDINARY_RESEARCH_SETTINGS } from "../../supabase/functions/legal-research-v2/shared/ordinaryResearchPolicy";
import { routeModel, ROUTER_SYSTEM } from "../../supabase/functions/legal-research-v2/beta/modelRouter";
import { chat, modelConfig, newUsageLedger } from "../../supabase/functions/legal-research-v2/shared/model";
import { parseEvaluationReasoningEffort } from "../../supabase/functions/legal-research-v2/shared/evaluationReasoning";
import { parseDirectProvider, directProviderConfigError, directPilotRunError, isDirectPilotState, directPilotPauseId } from "../../supabase/functions/legal-research-v2/shared/directProviderPolicy";
import { SOURCE_SEARCH_BUDGETS } from "../../supabase/functions/legal-research-v2/sources/contract";
import { DEFAULT_BUDGETS, type Intake } from "../../supabase/functions/legal-research-v2/types";
import { ordinaryRepairResumeError } from "../../supabase/functions/legal-research-v2/shared/ordinaryRepair";

const source = readFileSync("supabase/functions/legal-research-v2/index.ts", "utf8");
const tree = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
function loadFunction<T>(name: string, deps: Record<string, unknown>): T {
  const fn = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!fn) throw new Error(`Missing actual function ${name}`);
  const js = ts.transpileModule(fn.getText(tree).replace(/^export /, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(...Object.keys(deps), `${js}; return ${name};`)(...Object.values(deps)) as T;
}
const buildIntake = loadFunction<(input: Record<string, unknown>) => Intake>("buildIntake", {
  detectDockets: () => [], detectStatuteSections: () => [], DEFAULT_BUDGETS, SOURCE_SEARCH_BUDGETS,
  SOURCE_SCOUTING_CONTRACT: "existing source contract", separateDrafterEnabled: () => false,
});
const env: Record<string, string> = {
  // This suite exercises the ordinary action classifier, outside the optional planning cohort.
  V2_TASK_PLANNER_USERS: "off",
  SUPABASE_URL: "https://offline.invalid", SUPABASE_SERVICE_ROLE_KEY: "fixture-service",
  SUPABASE_ANON_KEY: "fixture-anon", V2_SMOKE_TOKEN: "fixture-smoke", V2_AGENT_MODEL: "openai/gpt-6-astra",
};
const baseDeps = {
  Deno: { env: { get: (key: string) => env[key] } },
  json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
  parseDirectProvider, directProviderConfigError, directPilotRunError, isDirectPilotState, directPilotPauseId,
  parseEvaluationReasoningEffort, modelConfig: () => ({ agent: env.V2_AGENT_MODEL }),
  localCorpusOnly, restrictsExternalSearch, compactPilot, isResearchVariant,
  assistantAccess, ownedAttachments, ORDINARY_RESEARCH_SETTINGS, buildIntake, resolveOrdinaryTransport: () => undefined, ORDINARY_RESEARCH_MODEL,
};
const classifierResult = { ok: true, http_status: 200, terminal: false, content: '{"action":"research","model":"astra"}', tool_calls: [], finish_reason: "stop", prompt_tokens: 2, completion_tokens: 1 };
function fixture(options: { direct?: boolean; chatPilot?: string; engine?: string; ordinaryUser?: boolean; nextTurn?: boolean; charged?: boolean; insertFails?: boolean; conversation?: boolean; academicEnabled?: boolean; saved?: { intake: Intake; resume: unknown }; classifierFailure?: boolean } = {}) {
  const runs: Array<{ intake: Intake; resume: unknown }> = [];
  const charges: unknown[] = [];
  const classifier = vi.fn(async () => { if (options.classifierFailure) throw new Error("classifier unavailable"); return classifierResult; });
  const admin = { from(table: string) {
    let inserted = false;
    const filters = new Map<string, unknown>();
    const candidate = () => {
      if (table === "user_roles") return { user_id: "owner", role: options.ordinaryUser ? "member" : "admin" };
      if (table === "legal_research_jobs" && inserted) return { id: "job" };
      if (table === "v2_eval_runs" && options.saved) return {
        id: "row", run_id: options.saved.intake.run_id, status: "paused",
        last_beat_at: null, agent_state: options.saved,
      };
      return null;
    };
    const result = () => {
      if (options.insertFails && inserted && table === "v2_eval_runs") return { data: null, error: "fixture" };
      const row: Record<string, unknown> | null = candidate();
      return { data: row && [...filters].every(([name, value]) => row[name] === value) ? row : null, error: null };
    };
    const q = {
      select: () => q, update: () => q, insert: () => { inserted = true; return q; },
      eq(name: string, value: unknown) { filters.set(name, value); return q; },
      is(name: string, value: null) { filters.set(name, value); return q; },
      maybeSingle: async () => result(),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve),
    };
    return q;
  } };
  const userClient = { auth: { getUser: async () => ({ data: { user: { id: "owner" } } }) }, rpc: async (name: string, args: unknown) => { charges.push({ name, args }); return { data: { ok: true, admin: options.chatPilot && !options.charged ? true : undefined }, error: null }; } };
  const handler = loadFunction<(req: Request) => Promise<Response>>("handleRequest", {
    ...baseDeps, enrollAdminResearch,
    resolveOrdinaryTransport: () => options.direct ? 'openai_direct' : undefined,
    Deno: { env: { get: (k: string) => k === "V2_D4_CHAT_ADMINS" ? options.chatPilot :
      k === "V2_ADMIN_RESEARCH_ENGINE" ? options.engine :
      k === "V2_TASK_PLANNER_USERS" && options.chatPilot ? "owner" : env[k] } },
    planTurn: async () => ({ turn: { action: "research", attachments: [], plan: {
      kind: "answer", version: 1, external_search: true, document_scope: "none", target_words: 300,
      word_limit: "max", jurisdictions: [], public_terms: [], requirements: ["fixture"], chapters: [], as_of: null,
    } }, route: { action: "research" } }),
    createClient: (_url: string, key: string) => key === env.SUPABASE_SERVICE_ROLE_KEY ? admin : userClient,
    parseProjectContext: () => ({ chapter: { index: 1, title: "fixture", role: "body" } }),
    academicWritingEnabled: () => options.academicEnabled ?? true,
    RESEARCH_CREDIT_COST: 10, SOURCE_SEARCH_CREDIT_COST: 3, ACADEMIC_CHAPTER_CREDIT_COST: 20,
    resolveOwnedProjectId: async () => null, setCostCorrelation: () => {},
    loadOwnedConversationContext: async () => ({ conversationId: options.conversation === false ? null : "conversation", context: options.chatPilot ? null : "context", turnIndex: options.nextTurn ? 2 : 1, previousAttachments: [], triggerAttachments: [] }),
    routeModel: (input: Parameters<typeof routeModel>[0]) => routeModel(input, { chat: classifier as never }),
    acquireOperationLock: async () => ({ ok: true, bypass: true }),
    driveRun: async (_admin: unknown, intake: Intake, resume: unknown) => { runs.push({ intake, resume }); },
    EdgeRuntime: { waitUntil: () => {} },
  });
  const invoke = (body: Record<string, unknown>, internal = false) => handler(new Request("https://offline.invalid", {
    method: "POST", headers: internal ? { "x-smoke-mode": "1", "x-smoke-token": "fixture-smoke" } : { Authorization: "Bearer fixture-owner" },
    body: JSON.stringify({ question: "synthetic research question", ...body }),
  }));
  return { runs, charges, classifier, invoke };
}
afterEach(() => vi.unstubAllGlobals());

describe("isolated research comparison through the request handler", () => {
  const experiment = { research_variant: "d3", background: true };

  it.each(["control", "d3", "d4", "d4_fast", "d5", "d6", "d7", "design_b"] as const)("pins %s with identical settings and a server run id", async variant => {
    const f = fixture();
    const response = await f.invoke({ ...experiment, research_variant: variant }, true);
    expect(response.status).toBe(202);
    const id = (await response.json()).run_id;
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0].intake).toMatchObject({ run_id: id, research_variant: variant, ...ORDINARY_RESEARCH_SETTINGS,
      budgets: DEFAULT_BUDGETS, agent_authored_answer: true, output_mode: "answer", attachments: [] });
    expect(f.runs[0].intake.agent_transport).toBeUndefined();
    expect(f.runs[0].intake.agent_direct_provider).toBeUndefined();
    expect(compactPilot(f.runs[0].intake)).toBe(["d5", "d6", "d7", "design_b"].includes(variant));
    expect(f.charges).toHaveLength(0);
    expect(f.classifier).not.toHaveBeenCalled();
  });

  it("limits D7 to private, chunked, text-only runs even after a checkpoint", async () => {
    const f = fixture();
    expect((await f.invoke({ ...experiment, research_variant: "d7" }, true)).status).toBe(202);
    const { intake } = f.runs[0];
    expect(() => assertD4Scope(intake, true, false, false)).not.toThrow();
    expect(() => assertD4Scope(intake, false, false, false)).toThrow("invalid_d4_scope");
    expect(() => assertD4Scope(intake, true, true, false)).toThrow("invalid_d4_scope");
    expect(() => assertD4Scope(intake, true, false, true)).toThrow("invalid_d4_scope");
    expect(() => assertD4Scope({ ...intake, d4_chat: "v1" }, true, false, false)).toThrow("invalid_d4_scope");
    const resumed = fixture({ saved: { intake, resume: { chunk_index: 1 } } });
    const reply = { action: "answer_clarification", run_id: intake.run_id, reply: "updated" };
    expect((await resumed.invoke(reply)).status).toBe(403);
    expect((await resumed.invoke({ ...reply, attachments: [] }, true)).status).toBe(403);
    expect(resumed.runs).toHaveLength(0);
    expect(resumed.charges).toHaveLength(0);
    expect((await resumed.invoke({ resume_run_id: intake.run_id }, true)).status).toBe(202);
    expect(resumed.runs[0].intake).toBe(intake);
    expect(resumed.runs[0].intake.research_variant).toBe("d7");
  });

  it.each([
    ["owner", false, "v1"], ["someone-else", false, undefined], ["owner", true, undefined],
  ] as const)("selects only the enrolled zero-delta chat preview (%s, charged %s)", async (chatPilot, charged, value) => {
    const f = fixture({ chatPilot, charged });
    expect((await f.invoke({ trigger_message_id: "message" })).status).toBe(202);
    expect(f.charges).toHaveLength(1);
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0].intake.d4_chat).toBe(value);
    expect(f.runs[0].intake.task_plan?.target_words).toBe(300);
    expect(f.runs[0].intake.research_variant).toBeUndefined();
  });

  it.each([
    [undefined, false, false, "design_b"], ["design_b", false, false, "design_b"],
    ["v2", false, false, undefined], ["typo", false, false, undefined],
    ["design_b", true, false, undefined], ["design_b", false, true, undefined],
  ] as const)("selects the admin engine for eligible new jobs only (%s, charged=%s, followup=%s)", async (engine, charged, nextTurn, value) => {
    const f = fixture({ chatPilot: " ", engine, charged, nextTurn });
    const response = await f.invoke({ trigger_message_id: "message" });
    expect(response.status).toBe(202);
    expect(f.runs[0].intake.d4_chat).toBe(value);
    expect(f.runs[0].intake.research_variant).toBeUndefined();
    expect(f.charges).toHaveLength(1);
  });

  it.each([
    [undefined, false, false, "design_b"], ["design_b", false, false, "design_b"],
    ["v2", false, false, undefined], ["design_b", true, false, undefined],
    ["design_b", false, true, undefined],
  ] as const)("pins B's gateway only on new eligible jobs under ordinary direct policy (%s, %s, %s)", async (engine, charged, nextTurn, value) => {
    const f = fixture({ direct: true, chatPilot: " ", engine, charged, nextTurn });
    expect((await f.invoke({ trigger_message_id: "message" })).status).toBe(202);
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0].intake.d4_chat).toBe(value);
    expect(f.runs[0].intake.agent_transport).toBe(value ? undefined : "openai_direct");
  });

  it("blocks non-admins and client overrides before a launch or charge", async () => {
    const f = fixture({ chatPilot: " ", ordinaryUser: true });
    expect((await f.invoke({ trigger_message_id: "message" })).status).toBe(403);
    const admin = fixture({ chatPilot: " " });
    for (const extra of [{ d4_chat: "design_b" }, { design_b: true }, { admin_research_engine: "design_b" },
        { research_variant: "design_b", background: true }]) {
      expect((await admin.invoke(extra)).status).toBe(403);
    }
    for (const f2 of [f, admin]) {
      expect(f2.charges).toHaveLength(0);
      expect(f2.runs).toHaveLength(0);
    }
  });

  it("keeps an authenticated app user out of experiments before charging", async () => {
    const f = fixture();
    expect((await f.invoke(experiment)).status).toBe(403);
    expect((await f.invoke({ d4_chat: "v1" })).status).toBe(403);
    expect((await f.invoke({ ...experiment, research_variant: "d7" })).status).toBe(403);
    expect((await f.invoke({ ...experiment, research_variant: "d6" })).status).toBe(403);
    expect((await f.invoke({ ...experiment, research_variant: "d5" })).status).toBe(403);
    expect((await f.invoke({ ...experiment, research_variant: "d4_fast" })).status).toBe(403);
    expect((await f.invoke({ ...experiment, research_variant: "d4" })).status).toBe(403);
    expect(f.charges).toHaveLength(0);
    expect(f.runs).toHaveLength(0);
  });

  it("rejects unknown arms, scope changes, overrides and re-selection on control requests", async () => {
    const f = fixture();
    for (const changes of [
      { question: "בדוק במאגר המקומי בלבד" }, { question: "השב ללא מחקר חיצוני" },
      { research_variant: "D3" }, { research_variant: null }, { research_variant: ["d7"] }, { background: false },
      { mode: "source_search" }, { attachments: [] }, { attachment_text: "private" },
      { agent_model: "other" }, { agent_provider: "openai" }, { agent_reasoning_effort: "high" },
      { budgets: { max_agent_steps: 1000 } }, { research_contract: "new" }, { run_id: "chosen" },
      { resume_run_id: "saved" }, { action: "answer_clarification" }, { action: "resume_watchdog" },
    ]) {
      for (const research_variant of ["d3", "d4", "d4_fast", "d5", "d6", "d7"]) {
        expect((await f.invoke({ ...experiment, research_variant, ...changes }, true)).status).toBe(400);
      }
    }
    expect(f.runs).toHaveLength(0);
  });

  it("never starts an untracked experiment after a failed insert", async () => {
    const f = fixture({ insertFails: true });
    expect((await f.invoke(experiment, true)).status).toBe(503);
    expect(f.runs).toHaveLength(0);
  });

  it("restores the saved arm for the next worker", async () => {
    const intake: Intake = { ...buildIntake({ run_id: "saved", question: "q", ...ORDINARY_RESEARCH_SETTINGS }),
      research_variant: "d3" };
    const f = fixture({ saved: { intake, resume: { chunk_index: 1 } } });
    expect((await f.invoke({ resume_run_id: "saved" }, true)).status).toBe(202);
    expect(f.runs[0].intake).toBe(intake);
    expect(f.runs[0].intake.research_variant).toBe("d3");
  });
});

describe("new ordinary research policy through the actual request handler", () => {
  it.each([
    ["new chat", {}, {}, 1, DEFAULT_BUDGETS],
    ["source search", { mode: "source_search" }, {}, 0, SOURCE_SEARCH_BUDGETS],
    ["academic context", { mode: "academic_chapter", project_context: {} }, {}, 0, DEFAULT_BUDGETS],
    ["standalone research", {}, { conversation: false }, 0, DEFAULT_BUDGETS],
    ["attached evidence", { attachments: [{ storage_path: "owner/research/file.pdf", file_name: "file.pdf", mime_type: "application/pdf" }] }, {}, 0, DEFAULT_BUDGETS],
    ["classifier failure", {}, { classifierFailure: true }, 1, DEFAULT_BUDGETS],
  ])("%s pins exact SOL 6.1 medium without new classifier calls or quota changes", async (_name, body, options, count, budgets) => {
    const f = fixture(options);
    const response = await f.invoke({ ...body, agent_model: "openai/gpt-6-astra", agent_reasoning_effort: "high", agent_provider: "openai" });
    expect(response.status).toBe(202);
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0].intake).toMatchObject({ ...ORDINARY_RESEARCH_SETTINGS, budgets });
    expect(f.runs[0].intake.agent_direct_provider).toBeUndefined();
    expect(f.classifier).toHaveBeenCalledTimes(count);
    expect(f.charges).toHaveLength(1);
  });

  it("preserves the academic feature freeze before any charge/classifier/research", async () => {
    const f = fixture({ academicEnabled: false });
    expect((await f.invoke({ mode: "academic_chapter", project_context: {} })).status).toBe(503);
    expect(f.runs).toHaveLength(0); expect(f.charges).toHaveLength(0); expect(f.classifier).not.toHaveBeenCalled();
  });

  it.each(["openai/gpt-6-astra", "openai/gpt-6-sol", null])("does not rewrite the saved legacy model %s on resume", async model => {
    const intake = buildIntake({ run_id: "saved", question: "q", agent_model: model, agent_reasoning_effort: "high" });
    const saved = { intake, resume: { agent_state: { messages: [] }, chunk_index: 2 } };
    const f = fixture({ saved });
    expect((await f.invoke({ resume_run_id: "saved", agent_model: ORDINARY_RESEARCH_MODEL }, true)).status).toBe(202);
    expect(f.runs[0].intake).toBe(intake); expect(f.runs[0].intake.agent_model).toBe(model);
    expect(f.runs[0].intake.agent_reasoning_effort).toBe("high"); expect(f.runs[0].resume).toBe(saved.resume);
    expect(f.classifier).not.toHaveBeenCalled();
  });

  it("new ordinary checkpoint retains its pin through resume despite the Astra env", async () => {
    const intake = buildIntake({ run_id: "saved", question: "q", ...ORDINARY_RESEARCH_SETTINGS });
    const f = fixture({ saved: { intake, resume: { chunk_index: 1 } } });
    expect((await f.invoke({ resume_run_id: "saved" }, true)).status).toBe(202);
    expect(f.runs[0].intake).toMatchObject(ORDINARY_RESEARCH_SETTINGS);
  });

  it.each(["openai/gpt-6-astra", "openai/gpt-6-sol"])("preserves authenticated internal override %s/high", async model => {
    const f = fixture();
    const response = await f.invoke({ agent_model: model, agent_reasoning_effort: "high", background: true }, true);
    expect(response.status).toBe(202); expect(f.runs[0].intake.agent_model).toBe(model);
    expect(f.runs[0].intake.agent_reasoning_effort).toBe("high"); expect(f.classifier).not.toHaveBeenCalled();
  });

  it("classifier prompt no longer makes model-tier decisions", () => {
    expect(ROUTER_SYSTEM).not.toMatch(/astra|"model"/i);
    expect(ROUTER_SYSTEM).toContain('"action"');
  });
});

describe("actual research pipeline model selection and checkpoint stability", () => {
  it.each([
    ["new ordinary", ORDINARY_RESEARCH_SETTINGS, ORDINARY_RESEARCH_MODEL],
    ["existing explicit", { agent_model: "openai/gpt-6-astra", agent_reasoning_effort: "high" }, "openai/gpt-6-astra"],
    ["existing unpinned", { agent_model: null }, "openai/gpt-6-astra"],
  ])("%s uses the intended persisted or legacy model before the first provider call", async (_name, settings, model) => {
    const intake = buildIntake({ run_id: "run", question: "q", ...settings });
    const runPipeline = loadFunction<(admin: unknown, intake: Intake, opts: unknown) => Promise<unknown>>("runPipeline", {
      ...baseDeps, ordinaryRepairResumeError,
      deserializeAgentState: () => ({ store: { all: () => [] }, messages: [], stats: {} }),
      RunTimer: { fromJSON: () => ({ add: () => {} }) }, EMPTY_ATTACHMENT_TELEMETRY: {},
      isValidMemoReady: () => false, CHUNK: { MAX_STEPS: 8, MAX_MS: 90000 },
      runResearchAgent: async (opts: { model: string; intake: Intake }) => {
        expect(opts.model).toBe(model); expect(opts.intake).toBe(intake);
        throw new Error("offline selection observed");
      },
    });
    await expect(runPipeline({}, intake, { resume: { usage: newUsageLedger(), agent_state: {}, started_at: 1 }, chunked: true })).rejects.toThrow("offline selection observed");
  });
});

describe("SOL 6.1 medium existing gateway transport (mocked only)", () => {
  it("uses Responses with exact model, medium, tools and replay, without native credentials", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("Deno", { env: { get: (key: string) => key === "LOVABLE_API_KEY" ? "synthetic-only" : undefined } });
    vi.stubGlobal("fetch", async (url: string, opts: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(opts.body)) });
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6.1-sol", reasoning: { effort: "medium" }, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`, { status: 200 });
    });
    const result = await chat({ model: ORDINARY_RESEARCH_MODEL, reasoningEffort: "medium", messages: [{ role: "user", content: "fixture" }], tools: [{ name: "fixture", description: "fixture", parameters: {} }], toolChoice: "required", replayReasoning: true });
    expect(result.ok).toBe(true); expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://ai.gateway.lovable.dev/v1/responses");
    expect(requests[0].body).toMatchObject({ model: ORDINARY_RESEARCH_MODEL, reasoning: { effort: "medium" }, store: false, stream: true, tool_choice: "required", tools: [{ type: "function", name: "fixture", strict: false }], include: ["reasoning.encrypted_content"] });
  });

  it("gateway rejection makes no fallback-model or native-provider request", async () => {
    const requests: string[] = [];
    vi.stubGlobal("Deno", { env: { get: () => "fixture-only" } });
    vi.stubGlobal("fetch", async (_url: string, opts: RequestInit) => { requests.push(JSON.parse(String(opts.body)).model); return new Response("model unavailable", { status: 400 }); });
    const result = await chat({ model: ORDINARY_RESEARCH_MODEL, reasoningEffort: "medium", messages: [] });
    expect(result.ok).toBe(false); expect(result.terminal).toBe(true); expect(requests).toEqual([ORDINARY_RESEARCH_MODEL]);
  });

  it("legacy/evaluation env config remains available without controlling the new public pin", () => {
    vi.stubGlobal("Deno", { env: { get: (key: string) => ({ V2_AGENT_MODEL: "openai/gpt-6-astra", V2_VERIFIER_MODEL: "existing-verifier", V2_DRAFTER_MODEL: "existing-drafter" })[key] } });
    expect(modelConfig()).toEqual({ agent: "openai/gpt-6-astra", verifier: "existing-verifier", drafter: "existing-drafter" });
    expect(ORDINARY_RESEARCH_SETTINGS).toEqual({ agent_model: "openai/gpt-6.1-sol", agent_reasoning_effort: "medium" });
  });
});
