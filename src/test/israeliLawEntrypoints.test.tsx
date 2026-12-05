/**
 * Stage 4 correction — the ACTUAL chat page (Index.tsx) statute path:
 * initial send and explicit regeneration. Only external boundaries are mocked
 * (auth/hooks, classifier, verified store, function transport); the typed
 * request is answered by the production server route with mocked search.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { findVerifiedSourceMatch } from "@/lib/verifiedSources";
import { saveCitationHistoryRecord } from "@/lib/citationHistorySave";

const m = vi.hoisted(() => ({
  invoke: vi.fn(), classify: vi.fn(), recordGeneration: vi.fn(), bubble: vi.fn(),
}));

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "acct-1" }, isAdmin: false, loading: false, signOut: vi.fn() }) }));
vi.mock("@/hooks/useOffice", () => ({ useOffice: () => ({ isOfficeAddin: true }) }));
vi.mock("@/hooks/useSubscription", () => ({ useSubscription: () => ({ loading: false, isLimitReached: false, isSubscribed: true, remaining: 1, limit: 1, incrementCount: vi.fn() }) }));
vi.mock("@/hooks/useCredits", () => ({ useCredits: () => ({ billingPeriodEndsAt: null, planMeta: { label: "x" } }) }));
vi.mock("@/hooks/useCitationSourceQuota", () => ({ useCitationSourceQuota: () => ({ sourceQuota: undefined, quotaError: false, referralPending: false, refreshQuota: vi.fn() }) }));
vi.mock("@/hooks/useProjects", () => ({ useProjects: () => ({ currentProject: null }) }));
vi.mock("@/hooks/useActivityLog", () => ({ useActivityLog: () => ({ log: vi.fn() }) }));
vi.mock("@/integrations/supabase/client", () => {
  const chain: Record<string, unknown> = {};
  const fn = () => chain;
  for (const k of ["from", "select", "or", "limit", "insert", "eq", "maybeSingle"]) chain[k] = fn;
  chain.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null });
  return { supabase: chain };
});
vi.mock("@/lib/sourceTypeClassifier", () => ({ resolveSourceType: m.classify }));
vi.mock("@/lib/verifiedSources", () => ({
  findVerifiedSourceMatch: vi.fn().mockResolvedValue(null), findSimilarVerifiedSource: vi.fn().mockResolvedValue(null),
  ensureVerifiedSources: vi.fn().mockResolvedValue({ invalid: 0, skipped: 0, added: 0 }),
  classifyVerifiedSource: vi.fn(), getVerifiedCategoryLabel: vi.fn(),
}));
vi.mock("@/lib/functionError", () => ({ invokeFunction: m.invoke, retryCitationFunction: vi.fn(), citationRetryDisclosure: vi.fn() }));
vi.mock("@/lib/citationHistorySave", () => ({ saveCitationHistoryRecord: vi.fn().mockResolvedValue({}) }));
vi.mock("@/lib/foreignClassificationStore", () => ({ recordGeneration: m.recordGeneration, clearItemsWithPrefix: vi.fn(), loadRecord: vi.fn(() => undefined), saveRecord: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn() }) }));
vi.mock("@/components/MessageBubble", () => ({
  MessageBubble: ({ msg, detectedType, onChangeSourceType, onAnswerCountry, onSelectHebrewBookChoice }: { detectedType?: string; msg: { role: string; content: string; countryQuestion?: { options: { id: string }[] }; hebrewBookChoice?: { options: { id: string; author: string }[] } }; onSelectHebrewBookChoice?: (c: string) => unknown; onChangeSourceType?: (t: string, p: unknown) => void; onAnswerCountry?: (c: string) => unknown }) => (m.bubble({ ...msg, detectedType }),
    <div data-testid={`bubble-${msg.role}`}>
      <span>{msg.content}</span>
      {onSelectHebrewBookChoice && msg.hebrewBookChoice?.options.map(o =>
        <button key={o.id} type="button" onClick={() => onSelectHebrewBookChoice(o.id)}>{o.author}</button>)}
      {onAnswerCountry && msg.countryQuestion?.options.map((o) => (
        <button key={o.id} type="button" onClick={() => onAnswerCountry(o.id)}>{`country-${o.id}`}</button>
      ))}
      {onChangeSourceType && (
        <button type="button" onClick={() => onChangeSourceType("case_law_database", {
          itemKey: "chat:0", sourceType: "case_law_database", supported: true, effectiveKey: "il-eff", inputFingerprint: "il-fp",
          manualChoice: { jurisdiction: "IL", sourceType: "case_law_database" },
        })}>regen-israel</button>
      )}
      {onChangeSourceType && (
        <button type="button" onClick={() => onChangeSourceType("foreign_case_other", {
          itemKey: "chat:0", sourceType: "foreign_case_other", supported: true, effectiveKey: "au-eff", inputFingerprint: "au-fp",
          manualChoice: { jurisdiction: "AU", jurisdictionId: "t2:australia", sourceType: "foreign_case_other", foreign: true },
        })}>regen-au</button>
      )}
      {onChangeSourceType && (
        <button type="button" onClick={() => onChangeSourceType("foreign_statute_uk", {
          itemKey: "chat:0", sourceType: "foreign_statute_uk", supported: true, effectiveKey: "eff", inputFingerprint: "fp",
        })}>regen-uk</button>
      )}
      {onChangeSourceType && (
        <button type="button" onClick={() => onChangeSourceType("foreign_case_us", {
          itemKey: "chat:0", sourceType: "foreign_case_us", supported: true, effectiveKey: "us-case-eff", inputFingerprint: "us-case-fp",
        })}>regen-us-case</button>
      )}
      {onChangeSourceType && <button type="button" onClick={() => {
        const j = /Cth|Austl|CLR|FCA|HCA/.test(msg.content) ? "AU" : "CA";
        const type = /Act/.test(msg.content) ? "foreign" : "foreign_case_other";
        onChangeSourceType(type, { itemKey:"chat:0", sourceType:type, supported:true, effectiveKey:"country", inputFingerprint:"raw", manualChoice: { jurisdiction:j, jurisdictionId:j === "AU" ? "t2:australia" : "t2:canada", sourceType:type, foreign:true } });
      }}>regen-country</button>}
      {onChangeSourceType && (["foreign_unpublished_manuscript", "foreign_thesis", "foreign", "foreign_newspaper", "foreign_journal_article", "foreign_book", "foreign_book_chapter"] as const).map((t) => (
        <button key={t} type="button" onClick={() => onChangeSourceType(t, {
          itemKey: "chat:0", sourceType: t, supported: t !== "foreign", effectiveKey: `eff-${t}`, inputFingerprint: `fp-${t}`,
        })}>{`regen-${t}`}</button>
      ))}
    </div>
  ),
}));
vi.mock("@/components/VerifiedAutocomplete", () => ({
  VerifiedAutocomplete: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="citation-input" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
const Null = () => null;
for (const path of ["LegalQAChat", "AppSidebar", "CitationHistorySidebar", "QAHistorySidebar",
  "ReLexLogo", "LoadingDots", "VerifiedSuggestionCard", "PublicationIntegrityCard", "BillTypeSelector", "TreatyTypeSelector",
  "CitationRequestStatusLink"]) {
  vi.doMock(`@/components/${path}`, () => ({ [path]: Null }));
}
vi.mock("@/components/research-chat/ResearchConversationSidebar", () => ({ ResearchConversationSidebar: Null }));

async function mountChat() {
  const { default: Index } = await import("@/pages/Index");
  render(<MemoryRouter><Index /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: /אזכור מהיר/ }));
}

async function send(text: string) {
  fireEvent.change(screen.getByLabelText("citation-input"), { target: { value: text } });
  await act(async () => { fireEvent.click(document.querySelector(".btn-send") as HTMLButtonElement); });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Live network forbidden"); }));
});


import * as trial from "@/lib/citationTrialQuota";
import { BibliographyGenerator } from "@/components/BibliographyGenerator";
import { BibliographyProvider } from "@/hooks/useBibliography";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WordFootnoteWorkflow } from "@/components/WordFootnoteWorkflow";
vi.mock("@/components/FootnotesSection", () => ({ WordFootnotePane: ({ children }: { children: import("react").ReactNode }) => <>{children}</> }));
const word = vi.hoisted(() => ({ inspect: vi.fn(), embed: vi.fn() }));
vi.mock("@/lib/docxFootnoteRoundtrip", () => ({ inspectDocxFootnotes: word.inspect, embedStyledFootnotes: word.embed,
  checkStyledFootnote: async () => null, checkStyledFootnotes: async () => null }));
const law = 'חוק החוזים האחידים 1982 פרסום מקורי';
const page = 'ס"ח 8';
const localAccounting = vi.spyOn(trial, "accountForLocalCitation");
beforeEach(() => {
  localAccounting.mockResolvedValue();
  m.classify.mockResolvedValue({ sourceType: "primary_legislation", source: "regex" });
  vi.mocked(findVerifiedSourceMatch).mockResolvedValue({ id: "poisoned-law", source_name: law,
    full_citation: 'חוק החוזים האחידים, התשמ"ג–1982, ס"ח 12.', source_type: "primary_legislation" } as Awaited<ReturnType<typeof findVerifiedSourceMatch>>);
});
describe("Israeli legislation — real app entrypoints, mocked IO only", () => {
  it("Quick Cite shows exact original page and bypasses the poisoned cache/provider", async () => {
    await mountChat(); await send(law);
    await waitFor(() => expect(m.bubble.mock.calls.map(([msg]) => msg).filter(msg => msg.role === "assistant").at(-1)?.content).toContain(page));
    expect(findVerifiedSourceMatch).not.toHaveBeenCalled(); expect(m.invoke).not.toHaveBeenCalled();
    expect(localAccounting).toHaveBeenCalledTimes(1);
  });
  it("Quick Cite keeps current-law section short without a model", async () => {
    await mountChat(); await send("סעיף 2 לחוק החוזים האחידים");
    await waitFor(() => expect(m.bubble.mock.calls.map(([msg]) => msg).filter(msg => msg.role === "assistant").at(-1)?.content).toBe('ס\' 2 לחוק החוזים האחידים, התשמ"ג–1982.'));
    expect(m.invoke).not.toHaveBeenCalled(); expect(findVerifiedSourceMatch).not.toHaveBeenCalled();
  });
  it("real Bibliography intake uses the same resolver before adding its approved entry", async () => {
    render(<TooltipProvider><BibliographyProvider><BibliographyGenerator /></BibliographyProvider></TooltipProvider>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: law } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /שלח לבדיקה/ })));
    await waitFor(() => expect(screen.getByRole("button", { name: /הוסף הכל לביבליוגרפיה \(1\)/ })).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /הוסף הכל לביבליוגרפיה/ })));
    // The real provider's account/project key is inspected, not guessed.
    const entries = Object.keys(localStorage).filter(k => k.startsWith("bibliography_entries")).flatMap(k => JSON.parse(localStorage.getItem(k) ?? "[]"));
    expect(entries.some(e => e.fullCitation?.includes(page))).toBe(true);
    expect(findVerifiedSourceMatch).not.toHaveBeenCalled(); expect(m.invoke).not.toHaveBeenCalled();
    expect(localAccounting).toHaveBeenCalledTimes(1);
  });
  const outside = "חוק העונשין 1977 פרסום מקורי";
  const returned = 'חוק העונשין, התשל"ז–1977, ס"ח 226.';
  function answerOfficial() {
    m.invoke.mockResolvedValueOnce({ data: { content: returned, sourceType:"primary_legislation",
      israeliLawPublication:{ issue:864, firstPage:226 }, publicationVerified:true } });
  }
  function expectOfficialCall() {
    expect(m.invoke).toHaveBeenCalledTimes(1);
    expect(m.invoke).toHaveBeenCalledWith("citation-chat",expect.objectContaining({rawInput:outside}),expect.anything());
    expect(findVerifiedSourceMatch).not.toHaveBeenCalled();
  }
  it("Quick Cite sends an unseeded primary law to citation-chat", async () => {
    answerOfficial(); await mountChat(); await send(outside);
    await waitFor(() => expect(m.bubble.mock.calls.map(([msg]) => msg).filter(msg => msg.role === "assistant").at(-1)?.content).toContain("226"));
    expectOfficialCall();
  });
  it("Bibliography sends an unseeded law to the same server entrypoint", async () => {
    answerOfficial();
    render(<TooltipProvider><BibliographyProvider><BibliographyGenerator /></BibliographyProvider></TooltipProvider>);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: outside } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /שלח לבדיקה/ })));
    const add = await screen.findByRole("button", { name: /הוסף הכל לביבליוגרפיה/ });
    await act(async () => fireEvent.click(add));
    const entries = Object.keys(localStorage).filter(k => k.startsWith("bibliography_entries")).flatMap(k => JSON.parse(localStorage.getItem(k) ?? "[]"));
    expect(entries.some(e => e.fullCitation?.includes("226"))).toBe(true);
    expectOfficialCall();
  });
  it.each([false,true])("Word proposal and approved-only export (unseeded=%s)", async (remote) => {
    const second = 'חוק השליחות 1965 פרסום מקורי';
    if (remote) answerOfficial();
    word.inspect.mockResolvedValue({ notes: [remote ? outside : law, second].map((text, i) => ({ id: String(i + 1), text, editableRanges: [{ start: 0, end: text.length }], paragraphRanges: [{ start: 0, end: text.length }] })), skippedNotes: [] });
    word.embed.mockResolvedValue(new Uint8Array([1]));
    URL.createObjectURL = vi.fn(() => "blob:synthetic"); URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<WordFootnoteWorkflow />);
    const file = new File(["synthetic"], "laws.docx"); Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
    fireEvent.change(screen.getByLabelText("מסמך DOCX"), { target: { files: [file] } });
    await screen.findByText("laws.docx"); fireEvent.click(screen.getByRole("button", { name: "המשך לבדיקת ההערות" }));
    fireEvent.click(screen.getByRole("button", { name: "בדוק 2 מקורות" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "אשר תיקון לאזכור 1" })).toBeEnabled());
    expect(word.embed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "אשר תיקון לאזכור 1" }));
    fireEvent.click(screen.getByRole("button", { name: /המשך להורדה · 1/ }));
    fireEvent.click(screen.getByRole("button", { name: /הורדת עותק מתוקן/ }));
    await waitFor(() => expect(word.embed).toHaveBeenCalledTimes(1));
    expect(word.embed.mock.calls[0][1]).toEqual([expect.objectContaining({ id: "1", approved: true, replacement: expect.stringContaining(remote ? "226" : page) })]);
    expect(word.embed.mock.calls[0][1].some(p => p.id === "2")).toBe(false);
    expect(localAccounting).toHaveBeenCalledTimes(remote ? 1 : 2);
    if (remote) expectOfficialCall(); else expect(m.invoke).not.toHaveBeenCalled();
  });
});
