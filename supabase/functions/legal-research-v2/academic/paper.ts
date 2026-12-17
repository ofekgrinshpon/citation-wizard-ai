/**
 * One resumable paper inside a V2 operation. No provider, billing or storage
 * calls are made by the stage transition. Only an already gated chapter is
 * persisted; the next chapter is a fresh V2 pass, not a reuse of model prose
 * as evidence. The persisted snapshot is service-side, never a request DTO.
 */
import type { DraftBlock, Intake, ToolBudgets, VerifiedEvidencePack, VerifiedSourceRef } from "../types.ts";
import type { SupabaseClient } from "../shared/primitives.ts";
import type { UsageLedger } from "../shared/model.ts";
import { formatCitation, renderAnswer } from "../drafting/render.ts";
import { parseProjectContext, type AcademicChapterRoleValue } from "./projectContext.ts";

type Plan = NonNullable<Intake["task_plan"]>;
type Role = AcademicChapterRoleValue;
type Section = { title: string; role: Role };
interface WrittenSection extends Section {
  revision: number;
  blocks: DraftBlock[];
  evidence: VerifiedEvidencePack;
  origins: Record<string, string>;
  gaps: string[];
}

export interface PaperSnapshot {
  schema: 1;
  revision: number;
  owner: string;
  conversation: string;
  run_id: string;
  parent_run_id?: string;
  topic: string;
  sections: WrittenSection[];
  target_words?: number;
  word_limit?: "max" | "min" | "target";
  count_footnotes?: boolean;
  requirements: string[];
}
export interface PaperState {
  phase: "outline" | "chapter" | "assemble";
  plan: Plan;
  document: PaperSnapshot;
  layout: Section[];
  /** Indices are zero-based internally, one-based in the planner and UI. */
  queue: number[];
  outlineGaps: string[];
  readingList: Array<{ citation: string; url?: string }>;
  priorNotes: string[];
  originalBudget: ToolBudgets;
  usage?: UsageLedger;
  /** Transient upload cache for the next chapter only, never part of a revision. */
  documents?: import("../evidence/evidenceStore.ts").EvidenceStoreJson;
}

const MAX_BODY_CHAPTERS = 6;
const MAX_SECTIONS = MAX_BODY_CHAPTERS + 2;
const clean = (s: unknown, n = 180) =>
  typeof s === "string" ? s.replace(/[\u0000-\u001f\u202a-\u202e]/g, " ").replace(/\s+/g, " ").trim().slice(0, n) : "";
const distinct = (xs: string[]) => [...new Set(xs.filter(Boolean))];
const texts = (xs: unknown, length = 220): string[] =>
  Array.isArray(xs) ? distinct(xs.map(x => clean(x, length))) : [];

/** Use the job for ownership and ordering, and a server-only row for evidence.
 * Never trust conversation metadata or a caller-supplied serialized draft. */
export async function loadPreviousPaper(
  admin: SupabaseClient, userId: string, conversationId: string | null,
): Promise<PaperSnapshot | null> {
  if (!userId || !conversationId) return null;
  const { data: job, error } = await admin.from("legal_research_jobs")
    .select("run_id:result->>run_id")
    .eq("user_id", userId).eq("conversation_id", conversationId).eq("status", "done")
    .eq("result->academic->>kind", "paper")
    .order("created_at", { ascending: false }).order("id", { ascending: false })
    .limit(1).maybeSingle();
  if (error || !job?.run_id) return null;
  const { data, error: readError } = await admin.from("v2_eval_runs")
    .select("snapshot:result->paper_snapshot").eq("run_id", job.run_id).eq("status", "done").maybeSingle();
  const snap = data?.snapshot as PaperSnapshot | undefined;
  if (readError || !snap || snap.schema !== 1 || snap.run_id !== job.run_id ||
    snap.owner !== userId || snap.conversation !== conversationId || !Array.isArray(snap.sections) ||
    !snap.sections.length || snap.sections.length > MAX_SECTIONS ||
    !snap.sections.every(s => !!s && Array.isArray(s.blocks) && Array.isArray(s.evidence?.claims))) return null;
  return snap;
}

type EditPlan = Pick<Plan, "edit_section" | "edit_sections" | "order">;
function requestedEdits(plan: EditPlan): number[] {
  const edits = new Set(plan.edit_sections ?? []);
  if (plan.edit_section != null) edits.add(plan.edit_section);
  return [...edits];
}

export function canEditPaper(
  plan: EditPlan, previous?: PaperSnapshot | null,
): boolean {
  if (!previous) return false;
  const n = previous.sections.length;
  const valid = (i: number) => Number.isInteger(i) && i >= 1 && i <= n;
  const edits = requestedEdits(plan);
  if (!edits.every(valid) || (plan.edit_sections && new Set(plan.edit_sections).size !== plan.edit_sections.length)) return false;
  if (plan.order?.length && (plan.order.length !== n || new Set(plan.order).size !== n || !plan.order.every(valid))) {
    return false;
  }
  return !!edits.length || !!plan.order?.length;
}

function planLayout(names: string[]): { layout: Section[]; overflow: boolean } {
  const titles = distinct(names.map(x => clean(x).replace(/^(?:פרק\s+)?(?:\d+|[א-ת]['׳])[.:)\s–-]+/u, "").trim()))
    .filter(x => !/^(?:מבוא|הקדמה|תקציר|סיכום|מסקנות|סיכום ומסקנות|ביבליוגרפיה|רשימת מקורות|תוכן עניינים|introduction|conclusion|references|bibliography)(?:$|[\s:–-])/iu.test(x));
  if (!titles.length) titles.push("המסגרת המשפטית והספרות", "בחינת הטיעון, ביקורת וחלופות");
  return {
    layout: [
      { title: "מבוא", role: "introduction" },
      ...titles.slice(0, MAX_BODY_CHAPTERS).map(title => ({ title, role: "body" as const })),
      { title: "סיכום ומסקנות", role: "conclusion" },
    ],
    overflow: titles.length > MAX_BODY_CHAPTERS,
  };
}

function goals(state: PaperState, ix: number): string[] {
  const { layout, document } = state;
  const section = layout[ix];
  const stage = section.role === "introduction"
    ? "שאלת המחקר, הבעיה, התזה ומבנה העבודה על יסוד הפרקים שנכתבו"
    : section.role === "conclusion"
    ? "תשובה לשאלת המחקר, ההסתייגויות ומגבלות המסקנה לאור פרקי הגוף"
    : "ביסוס משפטי מדויק ויישום על שאלת המחקר";
  const out = [section.title, stage];
  if (section.role === "body" && ix === layout.length - 2) out.push("טיעון נגדי והתמודדות מנומקת עמו");
  if (document.parent_run_id) {
    if (requestedEdits(state.plan).length === 1) out.push(...state.plan.requirements);
    else out.push("יישום השינויים שביקש המשתמש לפרק זה בלבד");
  }
  return distinct(out);
}

const countWords = (text: string) => text.split(/\s+/u).filter(Boolean).length;
const bodyWords = (blocks: DraftBlock[]) => blocks.reduce((n, b) => n + (b.type === "heading" ? 0 : countWords(b.text)), 0);

/** Adjust later allocations to actual lengths. Preliminary local citations can
 * be longer than the final shortened repeats. Only the assembled count decides
 * whether the user's limit was met. Never truncate a legal qualification. */
function chapterWords(state: PaperState): number | undefined {
  const { document: doc, queue, layout } = state;
  if (!doc.target_words) return undefined;
  const bodyCount = layout.filter(s => s.role === "body").length;
  const weight = (ix: number) => layout[ix].role === "body" ? 0.76 / Math.max(1, bodyCount) : 0.12;
  const remainingWeight = queue.reduce((n, ix) => n + weight(ix), 0);
  let spent = 0;
  doc.sections.forEach((s, ix) => {
    if (!s || queue.includes(ix)) return;
    spent += bodyWords(s.blocks);
    if (doc.count_footnotes) {
      spent += renderAnswer(s.blocks, s.evidence).footnotes.reduce((n, f) => n + countWords(f.citation), 0);
    }
  });
  const share = (doc.target_words - spent) * weight(queue[0]) / remainingWeight;
  return Math.max(1, doc.word_limit === "min" ? Math.ceil(Math.max(share, doc.target_words * weight(queue[0]))) : Math.floor(share));
}

/** Requirements of the whole paper stay intact in paper.plan. Chapter scoring
 * is scoped to the actual chapter; pending chapters are never marked complete. */
function chapterIntake(intake: Intake, state: PaperState): Intake {
  const { plan, document: doc, queue, layout } = state;
  const current = queue[0];
  const section = layout[current];
  const previous = doc.sections[current];
  const others = doc.sections.filter((s, i) => !!s && i !== current);
  const target = chapterWords(state);
  const requirements = goals(state, current);
  const context = parseProjectContext({
    research_question: doc.topic,
    outline: layout.map((s, index) => ({ index, title: s.title })),
    chapter: {
      ...section, index: current, instructions: requirements.join(" • "),
      existing_text_excerpt: previous?.blocks.map(b => b.text).join("\n"),
    },
    completed_chapters: others.map(s => ({
      title: s.title, summary: s.blocks.filter(b => b.type !== "heading").map(b => b.text).join(" "),
      key_points: s.evidence.claims.map(c => c.proposition),
    })),
    established_conclusions: state.priorNotes,
    known_sources: [...state.readingList, ...others.flatMap(s => s.evidence.claims.flatMap(c =>
      c.sources.map(ref => ({ citation: ref.display_title, url: ref.url }))))],
  });
  if (!context) throw new Error("invalid_paper_section");
  const contract = [
    "כתוב רק את הפרק הנוכחי. הטקסט יחובר אוטומטית לשאר העבודה. השמט כותרת ראשית, תוכן עניינים, ביבליוגרפיה ומספור ידני.",
    "המתווה, השיחה, הנוסח הקודם וממצאי הרקע משמשים לתכנון בלבד. יש לאמת כל טענה מול קטעי מקור שנקראו שוב. אם מקור חדש סותר את ההשערה, הסבר את ההבדל וסמן פער להמשך.",
    "הדרישות לעבודה כולה, ליישום לפי הרלוונטיות לפרק הזה בלבד: " + doc.requirements.join(" • "),
    target ? "הקצאת המילים לפרק הנוכחי היא " +
      (doc.word_limit === "max" ? "לכל היותר " : doc.word_limit === "min" ? "לפחות " : "כ־") +
      target + " מילים" + (doc.count_footnotes ? ", כולל הערות שוליים. השאר להן מקום." : ", ללא הערות שוליים.") : "",
    previous ? "דרישות התיקון לעבודה כולה. החל כאן רק את הנוגעות לפרק הנוכחי. " + plan.requirements.join(" • ") : "",
    previous ? "יישם את בקשת התיקון, שמור על יתר הטענות התקינות וההסתייגויות. זהו נוסח קודם לבדיקה בלבד:\n" +
      previous.blocks.map(b => b.text).join("\n").slice(0, 18000) : "",
  ].filter(Boolean).join("\n");
  return {
    ...intake, paper: state, academic_context: context,
    budgets: stageBudget(state.originalBudget, section.role === "body"),
    task_plan: { ...plan, requirements, target_words: target,
      word_limit: doc.word_limit, count_footnotes: doc.count_footnotes },
    research_contract: contract, footnote_offset: 0,
  };
}

// Bound total work even if a generated outline contains dozens of sections.
// No individual phase may exceed the original server policy.
function stageBudget(b: ToolBudgets, body: boolean): ToolBudgets {
  return {
    max_agent_steps: Math.min(b.max_agent_steps, body ? 20 : 14),
    max_search_calls: Math.min(b.max_search_calls, body ? 5 : 3),
    max_fetch_calls: Math.min(b.max_fetch_calls, body ? 8 : 5),
    max_lookup_calls: Math.min(b.max_lookup_calls, 3),
    max_raw_search_calls: Math.min(b.max_raw_search_calls, 1),
  };
}

export function startPaper(intake: Intake, options: {
  previous?: PaperSnapshot | null;
  conversationId?: string | null;
} = {}): Intake {
  const plan = intake.task_plan;
  const prev = options.previous;
  if (!plan || plan.kind !== "paper" || intake.output_mode === "sources" || intake.agent_direct_provider) {
    throw new Error("paper_requires_authorized_answer");
  }
  const owner = intake.attachment_owner_id ?? "";
  const conversation = options.conversationId ?? "";
  const edits = requestedEdits(plan);
  const edit = !!edits.length || !!plan.order?.length;
  if (edit && (!prev || !canEditPaper(plan, prev) || prev.conversation !== conversation || prev.owner !== owner)) {
    throw new Error("paper_revision_not_found");
  }
  const state: PaperState = {
    phase: "outline", plan, queue: [], layout: [], priorNotes: [], readingList: [], outlineGaps: [],
    originalBudget: intake.budgets,
    document: {
      schema: 1, revision: 1, owner, conversation, run_id: intake.run_id, topic: intake.question,
      sections: [], target_words: plan.target_words, word_limit: plan.word_limit,
      count_footnotes: plan.count_footnotes, requirements: [...plan.requirements],
    },
  };
  if (edit && prev) {
    const order = plan.order?.length ? plan.order : prev.sections.map((_, i) => i + 1);
    const sections = order.map(i => prev.sections[i - 1]);
    state.document = {
      ...prev, revision: prev.revision + 1, run_id: intake.run_id,
      parent_run_id: prev.run_id, sections, target_words: plan.target_words ?? prev.target_words,
      word_limit: plan.word_limit ?? prev.word_limit, count_footnotes: plan.count_footnotes ?? prev.count_footnotes,
    };
    state.layout = sections.map(({ title, role }) => ({ title, role }));
    if (edits.length) {
      state.phase = "chapter";
      // Targets refer to the original displayed edition. Rewrite the selected
      // body sections before updating the corresponding synthesis.
      const priority = (i: number) => sections[i].role === "body" ? 0 : sections[i].role === "conclusion" ? 1 : 2;
      state.queue = edits.map(i => order.indexOf(i)).sort((a, b) => priority(a) - priority(b) || a - b);
      return chapterIntake(intake, state);
    }
    state.phase = "assemble";
    return { ...intake, paper: state };
  }
  return {
    ...intake, paper: state, budgets: stageBudget(intake.budgets, false),
    task_plan: { ...plan, target_words: undefined, word_limit: undefined,
      requirements: ["שאלת מחקר", "עמדות מתחרות", "מתווה מבוסס מקורות"] },
    research_contract: [
      "שלב מחקר מקדים לעבודה. קרא את ההנחיות, אתר מקורות ראשוניים וספרות ובחן עמדה מתחרה. נסח ממצאים ראשוניים עם אסמכתאות.",
      "עדכן את המתווה הזמני בהתאם למקורות. החזר ב־drafting_brief.structure כותרות לפרקי הגוף בלבד, עד שישה פרקים. שמור כל דרישה מפורשת של המשתמש.",
      "מתווה ראשוני: " + plan.chapters.join(" • "),
      "דרישות העבודה: " + plan.requirements.join(" • "),
    ].join("\n"),
  };
}


export function paperProgress(state: PaperState): string {
  if (state.phase === "outline") return "בדיקת מקורות וגיבוש שאלת המחקר ומתווה העבודה";
  if (state.phase === "assemble") return "עריכת העבודה, בדיקת ההפניות והכנת הביבליוגרפיה";
  const index = state.queue[0];
  const title = state.layout[index].title;
  if (state.document.parent_run_id) return "עריכת הפרק · " + title;
  // The introduction is normally drafted last, so its ordinal is not progress.
  const written = state.document.sections.filter(Boolean).length;
  return "כתיבת הפרק " + title + " · הושלמו " + written + " מתוך " + state.layout.length + " פרקים";
}

function trustedPack(out: Record<string, unknown>): VerifiedEvidencePack {
  const pack = out.verified_evidence as VerifiedEvidencePack | undefined;
  // Identity, support, span and temporal checks ran in runPipeline. Drop any
  // unsupported residue here, never let a matching ID in another chapter rescue it.
  const claims = (pack?.claims ?? []).filter(c =>
    c.support_status === "supported" && !["contradicted", "unresolved"].includes(c.temporal_status ?? "") &&
    (!c.current_state_claim || c.temporal_status === "current_verified"))
    .map(c => ({ ...c, sources: c.sources.filter(s => s.support === "supports" && !!s.verified_span.trim()) }))
    .filter(c => c.sources.length);
  return { claims, unsupported_claims: [] };
}

function capture(
  state: PaperState, out: Record<string, unknown>, evidence: VerifiedEvidencePack,
): WrittenSection {
  const ix = state.queue[0];
  const section = state.layout[ix];
  const gaps = texts(out.gaps);
  if (out.completeness_status !== "complete" || out.research_complete === false || out.agent_error || out.drafter_error) {
    gaps.push("לא הושלמה בדיקת כל הדרישות והמקורות בפרק");
  }
  const verified = new Set(evidence.claims.flatMap(c => c.sources.map(s => s.source_id)));
  const blocks = ((out.paper_blocks as DraftBlock[] | undefined) ?? [])
    .filter(b => b.text.trim() && !(b.type === "heading" && clean(b.text) === section.title));
  const invalid = texts(out.invariant_errors).length || out.completeness_status === "insufficient" ||
    !blocks.some(b => b.type !== "heading" && b.source_ids.length) ||
    blocks.some(b => b.source_ids.some(id => !verified.has(id)));
  if (invalid) gaps.push("לא נמצאו די אסמכתאות מאומתות לנוסח הפרק");
  const origins = out.paper_origins as Record<string, string> | undefined;
  const used = new Set(blocks.flatMap(b => b.source_ids));
  return {
    ...section,
    revision: (state.document.sections[ix]?.revision ?? 0) + 1,
    blocks: invalid ? [] : blocks,
    evidence: {
      claims: invalid ? [] : evidence.claims.map(c => ({
        ...c, sources: c.sources.filter(s => used.has(s.source_id)),
      })).filter(c => c.sources.length),
      unsupported_claims: [],
    },
    origins: Object.fromEntries([...used].filter(id => typeof origins?.[id] === "string").map(id => [id, origins![id]])),
    gaps: distinct(gaps),
  };
}

// A failed edit must not deliver (or charge for) the unchanged paper. The last
// successful revision remains discoverable in the conversation.
export function failedPaper(message: string) {
  return {
    answer_markdown: message, footnotes: [], cited_source_ids: [], invariant_errors: [],
    verified_evidence: { claims: [], unsupported_claims: [] },
    completeness_status: "insufficient", research_complete: false,
    gaps: [message], unresolved_questions: [message], academic: null, paper_snapshot: null,
  };
}

export function advancePaper(intake: Intake, out: Record<string, unknown>):
  { next: Intake; result?: never } | { next: null; result: Record<string, unknown> } {
  const state = intake.paper;
  if (!state || state.phase === "assemble") throw new Error("invalid_paper_transition");
  const evidence = trustedPack(out);
  if (state.phase === "outline") {
    if (!evidence.claims.length) {
      return { next: null, result: failedPaper("לא נמצאו די מקורות מאומתים לביסוס העבודה. אפשר לצרף חומר נוסף ולנסות שוב.") };
    }
    const outline = texts(out.paper_outline);
    const { layout, overflow } = planLayout(outline.length ? outline : state.plan.chapters);
    const outlineGaps = overflow ? ["המתווה חורג משישה פרקי גוף. לא כל הפרקים נכתבו."] : [];
    const refs = evidence.claims.flatMap(c => c.sources);
    const readingList = [...new Map(refs.map(s => [s.source_id, { citation: s.display_title, url: s.url }])).values()];
    // The conclusion and introduction should reflect the body actually written.
    // Their position in the output is independent of their position in the queue.
    const queue = [...layout.slice(1).map((_, i) => i + 1), 0];
    return { next: chapterIntake(intake, {
      ...state, layout, phase: "chapter", queue, outlineGaps,
      priorNotes: texts(evidence.claims.map(c => c.proposition)).slice(0, 8),
      readingList: readingList.slice(0, 25),
    }) };
  }

  const [ix, ...queue] = state.queue;
  const section = capture(state, out, evidence);
  if (state.document.parent_run_id && section.gaps.length) {
    return { next: null, result: failedPaper("לא ניתן לאמת את התיקון המבוקש. הנוסח הקודם נשמר ללא שינוי.") };
  }
  const sections = state.document.sections.slice();
  sections[ix] = section;
  const next: PaperState = {
    ...state, queue, phase: queue.length ? "chapter" : "assemble",
    document: { ...state.document, sections },
  };
  return queue.length ? { next: chapterIntake(intake, next) } : { next: null, result: assemblePaper(next) };
}

/** Re-render all citation points in the final order. A local S1 is never a
 * cross-chapter identity. Match only by verified document fingerprint and
 * origin, preserving query parameters (distinct rulings often share a path). */
export function assemblePaper(state: PaperState) {
  const doc = state.document;
  if (state.phase !== "assemble" || state.queue.length || !state.layout.length ||
      !state.layout.every((_, i) => doc.sections[i])) throw new Error("paper_incomplete");
  const ids = new Map<string, string>();
  const bibliography = new Map<string, VerifiedSourceRef>();
  const pack: VerifiedEvidencePack = { claims: [], unsupported_claims: [] };
  const blocks: DraftBlock[] = [];
  const gaps = [...state.outlineGaps];
  let words = 0;
  for (const [ix, section] of doc.sections.entries()) {
    gaps.push(...section.gaps.map(g => section.title + " — " + g));
    blocks.push({ type: "heading", text: (ix + 1) + ". " + section.title, source_ids: [] });
    if (!section.blocks.length) {
      blocks.push({ type: "paragraph", text: "חסרות אסמכתאות מאומתות להשלמת הפרק.", source_ids: [] });
      continue;
    }
    const local = new Map<string, VerifiedSourceRef>();
    const localLocators = new Map<string, Set<string>>();
    for (const claim of section.evidence.claims) {
      const sources = claim.sources.map(ref => {
        const hash = section.origins[ref.source_id];
        const key = hash ? JSON.stringify([hash, ref.url || ref.display_title]) : JSON.stringify([ix, ref.source_id, null]);
        const id = ids.get(key) ?? "S" + (ids.size + 1);
        ids.set(key, id);
        const globalRef = { ...ref, source_id: id };
        if (!local.has(ref.source_id)) local.set(ref.source_id, globalRef);
        const values = localLocators.get(ref.source_id) ?? new Set<string>();
        values.add(ref.locator?.trim() ?? "");
        localLocators.set(ref.source_id, values);
        return globalRef;
      });
      pack.claims.push({ ...claim, claim_id: (ix + 1) + ":" + claim.claim_id, sources });
    }
    for (const block of section.blocks) {
      const locators: Record<string, string> = {};
      const source_ids = block.source_ids.map(old => {
        const ref = local.get(old);
        if (!ref) throw new Error("paper_unverified_source");
        // An explicit empty map means the claim had no verified locator.
        // Never inherit a different claim's page based on source identity.
        const locator = block.source_locators !== undefined ? block.source_locators[old]
          : localLocators.get(old)?.size === 1 ? ref.locator : undefined;
        if (locator) locators[ref.source_id] = locator;
        if (!bibliography.has(ref.source_id)) bibliography.set(ref.source_id, ref);
        return ref.source_id;
      });
      blocks.push({ type: block.type, text: block.text, source_ids: distinct(source_ids), source_locators: locators });
      if (block.type !== "heading") words += countWords(block.text);
    }
  }
  if (!bibliography.size) return failedPaper("לא נמצאו די אסמכתאות מאומתות להשלמת העבודה.");
  blocks.push({ type: "heading", text: "ביבליוגרפיה", source_ids: [] });
  for (const { display_title, url, bibliographic } of bibliography.values()) {
    blocks.push({ type: "list_item", text: formatCitation({ display_title, url, bibliographic }), source_ids: [] });
  }
  const rendered = renderAnswer(blocks, pack);
  if (rendered.invariant_errors.length || !rendered.footnotes.length) {
    return failedPaper("לא ניתן היה לאמת את מספור ההפניות בעבודה.");
  }
  const footnoteWords = rendered.footnotes.reduce((n, f) => n + countWords(f.citation), 0);
  const proseWords = words;
  if (doc.count_footnotes) words += footnoteWords;
  const limit = doc.target_words;
  if (limit) {
    const mismatch = doc.word_limit === "max" ? words > limit : doc.word_limit === "min" ? words < limit
      : Math.abs(words - limit) > limit * 0.1;
    if (mismatch) {
      const kind = doc.word_limit === "max" ? "התקרה היא " : doc.word_limit === "min" ? "המינימום הוא " : "היעד הוא ";
      gaps.push("היקף הטיוטה הוא " + words + " מילים " +
        (doc.count_footnotes ? "כולל" : "ללא") + " הערות שוליים. " + kind + limit + " מילים.");
    }
  }
  const complete = gaps.length === 0;
  return {
    ...rendered,
    answer_markdown: (complete ? "" : "**טיוטה חלקית**\n\n" + gaps.join("\n\n") + "\n\n") + rendered.answer_markdown,
    research_complete: complete, completeness_status: complete ? "complete" : "partial",
    verified_evidence: pack, unresolved_questions: gaps, gaps, paper_snapshot: doc,
    academic: {
      kind: "paper", revision: doc.revision, words, prose_words: proseWords,
      footnote_words: footnoteWords, count_footnotes: doc.count_footnotes === true,
      target_words: doc.target_words, word_limit: doc.word_limit,
      sections: doc.sections.map(({ title, role, revision }, i) => ({ number: i + 1, title, role, revision })),
    },
  };
}

