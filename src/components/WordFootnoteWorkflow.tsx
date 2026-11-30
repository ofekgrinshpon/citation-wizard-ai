import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Pencil } from "lucide-react";
import { mapEditedWordInput, wordEditCoordinates, editedProtection } from "@/lib/wordInputOverride";
import { FormattedCitation } from "@/components/FormattedCitation";
import { mapWordSources, validateWordSource, type WordMappedSource } from "@/lib/wordSourceMap";
import { proposeWordRepeats, invalidateWordDependents } from "@/lib/wordRepeatContext";
import { ForeignSourcePicker } from "./ForeignSourcePicker";
import { isForeignSourceType } from "@/data/bluebook/types";
import type { GenerationPlan, ClassificationRecord } from "@/lib/foreignClassification";
import { planWordFootnote, hasMultipleSourceSignals, isUnboundRepeatReference } from "@/lib/wordFootnotePlan";
import { CitationRequestStatusLink } from "./CitationRequestStatusLink";
import { WordNoteSelection } from "./WordNoteSelection";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { FootnoteReviewCard, type ReviewCardCell } from "./FootnoteReviewCard";
import { useAuth } from "@/hooks/useAuth";
import { useProjects } from "@/hooks/useProjects";
import { runCitation } from "@/lib/runCitation";
import { TRIAL_SOURCE_LIMIT, trialQuotaReachedMessage } from "@/lib/citationTrialQuota";
import { selectForeignCaseChoice, selectBookEditionChoice, WORD_HOST } from "@/lib/citationPlanner";
import { normalizeAbbreviations, SOURCE_TYPE_LABELS } from "@/data/abbreviations";
import { lineDirection } from "@/lib/textDirection";
import { citationTextOnly, escapeCitationLiteral } from "@/lib/citationSegments";
import { newTelemetryBatch, sourceTelemetry } from "@/lib/costTelemetry";
import { docxUploadLimit } from "@/lib/docxFootnoteLimits";
import { inspectDocxFootnotes, embedStyledFootnotes, checkStyledFootnote, checkStyledFootnotes } from "@/lib/docxFootnoteRoundtrip";
import { styleIssueReason } from "@/lib/wordStyleIssue";
import { applyOverride, planGeneration, reconcileRecord } from "@/lib/foreignClassification";
import { quickOverride } from "@/lib/foreignQuickPick";

type Session = Awaited<ReturnType<typeof inspectDocxFootnotes>>;
type Span = { noteId: string; start: number; end: number };
/** Generic fail-closed notice plus the exact preflight reason, when one is known. */
function StyleIssueNotice({ issue }: { issue: string }) {
  const reason = styleIssueReason(issue);
  return <div className="space-y-1 text-sm text-amber-900">
    <p>לא ניתן לשמור את עיצוב האזכור בבטחה. ההערה תישאר ללא שינוי.</p>
    {reason && <p className="text-xs">הסיבה: {reason}.</p>}
  </div>;
}
type Row = ReviewCardCell & WordMappedSource & { fullOutput?: string | null; repeatProposal?: boolean; classification?: GenerationPlan | null; classificationRecord?: ClassificationRecord; noteId: string; originalText: string; start: number; end: number; crossesRuns?: boolean; needsStyleRevalidation?: boolean; manualDraft?: string; styleIssue?: string | null };
const button = "min-h-11 rounded-lg border border-border bg-background px-4 py-2 text-sm font-medium transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary";
const primaryButton = `${button} border-primary bg-primary text-primary-foreground hover:bg-primary/90`;
const steps = ["בחירת מסמך", "סימון דברי הסבר", "בדיקת תיקונים", "הורדת עותק"];

/** Files and extracted text live only in this mounted panel, never localStorage.
 * Generation uses the existing server protocol. Import/export never call providers.
 */
/** The card's own identification, shown by the foreign classification card when its local detector finds nothing. */
function hostForeignLabel(type: string | undefined): string | undefined {
  if (!type || type === "foreign" || type === "unknown") return undefined;
  return (SOURCE_TYPE_LABELS as Record<string, string>)[type];
}

export type WordSourceQuota = { remaining: number; loading?: boolean; referralPending?: boolean };
export function WordFootnoteWorkflow({ onBusyChange, sourceQuota, active = true }: { onBusyChange?: (busy: boolean) => void; sourceQuota?: WordSourceQuota; active?: boolean }) {
  const fileLimit = docxUploadLimit(typeof navigator === "undefined" ? undefined : navigator);
  const { user } = useAuth();
  const { currentProject } = useProjects();
  const noteListId=useId();
  const [session, setSession] = useState<Session | null>(null);
  const [filename, setFilename] = useState("");
  const [step, setStep] = useState(0);
  const [openNotes, setOpenNotes] = useState<Set<string>>(new Set());
  const [reviewSelection, setReviewSelection] = useState<{ id: string | null; visited: Set<string> }>({ id: null, visited: new Set() });
  const selectReviewNote = (id: string | null) => setReviewSelection(old =>
    ({ id, visited: id && !old.visited.has(id) ? new Set([...old.visited, id]) : old.visited }));
  const [editingRow, setEditingRow] = useState<number | null>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const lastStep = useRef(step);
  useEffect(() => {
    if (active && lastStep.current !== step) stepHeading.current?.focus({ preventScroll: true });
    lastStep.current = step;
  }, [active, step]); // Returning to the pane does not move focus or scroll.
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const hasOpenWork = !!session || busy;
  useEffect(() => {
    if (!hasOpenWork) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasOpenWork]);
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<string>>(new Set());
  const sourceMapKey = rows.map(row => `${row.sourceId}:${row.input}`).join("\n");
  const quotaLimit = sourceQuota && !sourceQuota.loading && Number.isFinite(sourceQuota.remaining)
    ? Math.max(0, Math.floor(sourceQuota.remaining)) : 0;
  const selectionMap = useRef("");
  // Reconcile only the local selection. The authenticated server still reserves
  // each source before any engine work, including races with another tab.
  useEffect(() => {
    if (!sourceQuota || sourceQuota.loading || busy) return;
    const remapped = selectionMap.current !== sourceMapKey;
    selectionMap.current = sourceMapKey;
    setSelectedSourceIds(previous => {
      const available = rows.filter(r => !r.output && r.status !== "error" && !r.bookEditionChoice && !r.foreignChoice && !r.retryChoice);
      const candidates = remapped ? available : available.filter(r => previous.has(r.sourceId));
      return new Set(candidates.slice(0, quotaLimit).map(r => r.sourceId));
    });
  }, [sourceMapKey, quotaLimit, sourceQuota?.loading, busy, !!sourceQuota]);
  const [protectedSpans, setProtectedSpans] = useState<Span[]>([]);
  const [inputEdits, setInputEdits] = useState<Record<string,string>>({});
  const [inputEditor, setInputEditor] = useState<{noteId:string; value:string}|null>(null);
  const [selection, setSelection] = useState<Span | null>(null);

  const [batchProgress,setBatchProgress]=useState<{current:number;total:number;stopping:boolean}|null>(null);
  const stopBatch=useRef(false);
  useEffect(() => { onBusyChange?.(busy); return () => onBusyChange?.(false); }, [busy, onBusyChange]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [batchDone, setBatchDone] = useState(false);
  const epoch = useRef(0);
  const lock = useRef(false);
  // Keep uncertain/failed request identity across clear/reimport in this account/project.
  // This panel deliberately offers no retry authority of its own.
  const blockedNotes = useRef(new Map<string, { requestId?: string; message: string }>());
  const noteKey = (row: Pick<Row, "noteId" | "originalText">) => `${row.noteId}:${row.originalText}`;
  const scope = `${user?.id ?? ""}:${currentProject?.id ?? ""}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const inputRef = useRef<HTMLInputElement>(null);

  const clear = () => {
    epoch.current++;
    setResetOpen(false);
    selectionMap.current = ""; setSelectedSourceIds(new Set());
    setInputEdits({}); setInputEditor(null);
    setStep(0); setOpenNotes(new Set()); setReviewSelection({ id: null, visited: new Set() }); setEditingRow(null);
    lock.current = false;stopBatch.current=false;setBatchProgress(null);
    setBusy(false); setSession(null); setRows([]); setProtectedSpans([]); setSelection(null); setFilename(""); setError(""); setNotice("");
    if (inputRef.current) inputRef.current.value = "";
  };
  const invalidate = () => { epoch.current++; };
  useLayoutEffect(() => { blockedNotes.current.clear(); clear(); return invalidate; }, [scope]);

  const importFile = async (file: File | undefined) => {
    if (!file || lock.current) return;
    clear();
    if (!/\.docx$/i.test(file.name)) { setError("יש לבחור קובץ DOCX בלבד."); return; }
    if (file.size > fileLimit.bytes) { setError(`הקובץ גדול מדי. המגבלה היא ${fileLimit.mb} MB.`); return; }
    lock.current = true; setBusy(true);
    const version = epoch.current;
    const owner = scope;
    try {
      const inspected = await inspectDocxFootnotes(await file.arrayBuffer());
      if (version !== epoch.current || owner !== currentScope.current) return;
      const importedRows=inspected.notes.flatMap((note,index) => mapWordSources(note,[]).sources.map((source,part)=>({
        ...source,id:index+1+part*250,noteId:note.id,originalText:note.text,output:null,status:"empty" as const,approved:false,
      })));
      if(importedRows.length>1000)throw new Error("ניתן לבדוק עד 1,000 מקורות במסמך אחד.");
      setSession(inspected);setFilename(file.name);setStep(1);setRows(importedRows);setOpenNotes(new Set(inspected.notes.length===1?[inspected.notes[0].id]:[]));
      const singleNote = inspected.notes.length === 1 ? inspected.notes[0].id : null;
      setReviewSelection({ id: singleNote, visited: new Set(singleNote ? [singleNote] : []) });
      setNotice("");
    } catch (e) {
      if (version === epoch.current) setError(e instanceof Error ? e.message : "לא ניתן לקרוא את המסמך.");
    } finally { if (version === epoch.current) { lock.current = false; setBusy(false); } }
  };

  const overlaps = (a: Span, b: Span) => a.noteId === b.noteId && a.start < b.end && b.start < a.end;
  const selectSpan = (noteId: string, start: number, end: number) => {
    if (lock.current || start === end) return;
    const note = session?.notes.find(n => n.id === noteId);
    const edited = note && inputEdits[noteId];
    if (note && edited !== undefined) {
      const originalSpan = wordEditCoordinates(note.text,edited).toOriginal({start,end});
      if (!originalSpan || note.text.slice(originalSpan.start,originalSpan.end) !== edited.slice(start,end)) {
        setSelection(null);setError("אפשר להגן רק על הסבר שנשאר ללא שינוי ביחס למסמך המקורי.");return;
      }
      start=originalSpan.start;end=originalSpan.end;
    }
    if (!note || start < 0 || end > note.text.length || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(note.text.slice(start, end))) {
      setSelection(null); setError("הבחירה חוצה תו שאינו נתמך. יש לבחור תווים שלמים."); return;
    }
    if(editingRow!==null && protectedSpans[editingRow]?.noteId!==noteId)setEditingRow(null);
    setSelection(old => old?.noteId === noteId && old.start === start && old.end === end ? old : { noteId, start, end }); setError("");
  };
  const updateProtection = (next: Span[], noteId: string) => {
    if (lock.current || !session) return;
    const note = session.notes.find(n => n.id === noteId)!;
    const spans=next.filter(s => s.noteId === noteId);
    const plan = inputEdits[noteId]===undefined ? mapWordSources(note,spans) : mapEditedWordInput(note,inputEdits[noteId],spans);
    if(rows.filter(r=>r.noteId!==noteId).length+plan.sources.length>1000){setError("ניתן לבדוק עד 1,000 מקורות במסמך אחד.");return;}
    epoch.current++;
    setProtectedSpans(next);
    setRows(old => invalidateWordDependents([...old.filter(row => row.noteId !== noteId), ...plan.sources.map((source,part)=>({
      ...source,id:session.notes.indexOf(note)+1+part*250,noteId,originalText:note.text,
      output:null,status:"empty" as const,approved:false,
    }))],session.notes.map(n=>n.id),noteId).sort((a,b)=>session.notes.findIndex(n=>n.id===a.noteId)-session.notes.findIndex(n=>n.id===b.noteId)||a.start-b.start));
    setSelection(null); setEditingRow(null); setError(plan.kind==='unresolved' ? plan.reason??"לא ניתן למפות את העריכה בבטחה." : ""); setNotice("");
  };
  const saveInputEdit = (noteId: string, value: string | undefined) => {
    if (lock.current || !session) return;
    const note=session.notes.find(n=>n.id===noteId);if(!note)return;
    const spans=protectedSpans.filter(s=>s.noteId===noteId);
    const plan=value===undefined?mapWordSources(note,spans):mapEditedWordInput(note,value,spans);
    if(value!==undefined && plan.kind!=='mapped'){setError(plan.reason??"לא ניתן לשמור את הקלט.");return;}
    if(rows.filter(r=>r.noteId!==noteId).length+plan.sources.length>1000){setError("ניתן לבדוק עד 1,000 מקורות במסמך אחד.");return;}
    epoch.current++;
    setInputEdits(old=>{const next={...old};if(value===undefined)delete next[noteId];else next[noteId]=value;return next;});
    setRows(old=>invalidateWordDependents([...old.filter(r=>r.noteId!==noteId),...plan.sources.map((source,part)=>({
      ...source,id:session.notes.indexOf(note)+1+part*250,noteId,originalText:note.text,output:null,status:"empty" as const,approved:false,
    }))],session.notes.map(n=>n.id),noteId).sort((a,b)=>session.notes.findIndex(n=>n.id===a.noteId)-session.notes.findIndex(n=>n.id===b.noteId)||a.start-b.start));
    setInputEditor(null);setSelection(null);setEditingRow(null);setError("");setNotice("הקלט נשמר לבדיקה בלבד. המסמך המקורי לא השתנה; התוצאה תדרוש אישור.");
  };
  const markSelection = () => {
    if (lock.current || !selection || !session) return;
    if (protectedSpans.length >= 1000 && editingRow === null) { setError("ניתן לסמן עד 1,000 קטעי הסבר."); return; }
    const remaining = protectedSpans.filter((_, index) => index !== editingRow);
    if (remaining.some(span => overlaps(span, selection))) { setError("הבחירה חופפת לטקסט הסבר שכבר סומן."); return; }
    updateProtection([...remaining, selection], selection.noteId);
  };
  const changeRow = (id: number, update: Partial<Row>) => {
    if (lock.current) return;
    setRows(old => {
      const changed=old.find(row=>row.id===id);if(!changed)return old;
      const invalidated=invalidateWordDependents(old,session?.notes.map(n=>n.id)??[],changed.noteId,changed.start);
      return invalidated.map(row=>row.id===id?{...row,...update,approved:false,completion:undefined,pastedCitation:undefined,bookEditionChoice:undefined,foreignChoice:undefined,retryChoice:undefined,
        ...(Object.prototype.hasOwnProperty.call(update,"output")?{fullOutput:update.output,repeatProposal:false}:{}),
        ...(blockedNotes.current.has(noteKey(row))?{status:"error" as const,requestId:blockedNotes.current.get(noteKey(row))!.requestId,errorMsg:blockedNotes.current.get(noteKey(row))!.message}:{})}:row);
    });
  };
  /** `retry` (single row only): a chosen result option or country, sent as one new check. */
  const generate = async (onlyId?: number, retry?: { rawInput?: string; resultSelection?: boolean; patch?: Partial<Row> }) => {
    if (lock.current || !session || (sourceQuota && (sourceQuota.loading || quotaLimit === 0))) return;
    const selected = rows.filter(row => row.end > row.start && row.input.trim() && (!sourceQuota || (onlyId !== undefined && (!!row.output || !!row.retryChoice)) || selectedSourceIds.has(row.sourceId)) && !blockedNotes.current.has(noteKey(row)) && (onlyId === undefined ? !row.output && row.status !== "error" && !row.bookEditionChoice && !row.foreignChoice && !row.retryChoice : row.id === onlyId))
      .map(row => retry?.patch && row.id === onlyId ? { ...row, ...retry.patch } : row);
    if (!selected.length || (sourceQuota && selected.length > quotaLimit)) return;
    lock.current = true;stopBatch.current=false;setBatchProgress({current:0,total:selected.length,stopping:false}); setBusy(true); setError(""); setNotice(""); setBatchDone(false);
    setRows(old=>{
      let next=old;
      for(const row of selected)next=invalidateWordDependents(next,session.notes.map(n=>n.id),row.noteId,row.start);
      const selectedIds=new Set(selected.map(row=>row.id));
      return next.map(row=>selectedIds.has(row.id)?{...row,...(retry?.patch&&row.id===onlyId?retry.patch:{}),approved:false,bookEditionChoice:undefined,foreignChoice:undefined,retryChoice:undefined,output:row.repeatProposal?(row.fullOutput??row.output):row.output,repeatProposal:false}:row);
    });
    const version = epoch.current;
    const owner = scope;
    const isCurrent = () => version === epoch.current && owner === currentScope.current;
    const batch = newTelemetryBatch("footnotes");
    let exhaustedDuringRun = false;
    // Sequential, no automatic retry. Reset/navigation invalidate delivery and further dispatch.
    for (const [index,row] of selected.entries()) {
      if (!isCurrent() || stopBatch.current) break;
      setBatchProgress({current:index+1,total:selected.length,stopping:false});
      if (blockedNotes.current.has(noteKey(row))) continue;
      const original=session.notes.find(n=>n.id===row.noteId);
      if(!original)continue;
      const edited=inputEdits[row.noteId];
      const valid=edited===undefined?validateWordSource(original,protectedSpans.filter(p=>p.noteId===row.noteId),row):mapEditedWordInput(original,edited,protectedSpans.filter(p=>p.noteId===row.noteId)).sources.some(source=>source.sourceId===row.sourceId&&source.input===row.input&&source.start===row.start&&source.end===row.end);
      if(!valid)continue;
      const originalIssue=await checkStyledFootnote(session,{id:row.noteId,originalText:row.originalText,start:row.start,end:row.end,replacement:escapeCitationLiteral(row.originalText.slice(row.start,row.end)),approved:true},protectedSpans.filter(p=>p.noteId===row.noteId).map(p=>({...p,id:p.noteId,originalText:row.originalText})));
      if(!isCurrent()||stopBatch.current)break;
      if(originalIssue){setRows(old=>old.map(r=>r.id===row.id?{...r,styleIssue:originalIssue,approved:false}:r));continue;}
      setRows(old => old.map(r => r.id === row.id ? { ...r, status: "loading", approved: false } : r));
      blockedNotes.current.set(noteKey(row), { message: "בקשה זו עדיין בטיפול. אין ליצור ניסיון נוסף לפני בירור התוצאה." });
      try {
        const result = await runCitation({ rawInput: retry?.rawInput ?? row.manualDraft ?? row.input, overrideType: row.classification?.sourceType ?? row.sourceTypeOverride, manualChoice: row.classification?.manualChoice,
          projectId: currentProject?.id, useVerifiedStore: !retry?.resultSelection, isResultCurrent: isCurrent, recordChoices: true, resultSelection: retry?.resultSelection,
          referralAccountId: sourceQuota?.referralPending ? user?.id : undefined, telemetry: sourceTelemetry(batch) });
        if (owner === currentScope.current) blockedNotes.current.delete(noteKey(row));
        if (!isCurrent()) break;
        if (hasMultipleSourceSignals(citationTextOnly(result.citation)) || isUnboundRepeatReference(citationTextOnly(result.citation))) {
          setRows(old => old.map(r => r.id === row.id ? {...r,output:null,bookEditionChoice:undefined,foreignChoice:undefined,retryChoice:undefined,status:"error",approved:false,errorMsg:"התוצאה עשויה לכלול כמה מקורות או הפניה למקור קודם שלא קושר. נדרש טיפול נוסף; ההערה תישאר ללא שינוי."} : r));
          continue;
        }
        const styleIssue=await checkStyledFootnote(session,{id:row.noteId,originalText:row.originalText,start:row.start,end:row.end,replacement:result.citation,approved:true},protectedSpans.filter(p=>p.noteId===row.noteId).map(p=>({...p,id:p.noteId,originalText:row.originalText})));
        if (!isCurrent()) break;
        setRows(old => old.map(r => r.id === row.id ? { ...r, output: result.citation, fullOutput:result.citation, repeatProposal:false,needsStyleRevalidation:false,manualDraft:undefined,styleIssue,
          completion: result.completion, pastedCitation: result.pastedCitation, bookEditionChoice: result.bookEditionChoice, foreignChoice: result.foreignChoice, retryChoice: result.retryChoice, status: row.classification?.warning ? "warning" : result.status, detectedType: result.sourceType, warningMsg: [result.warningMsg, row.classification?.warning].filter(Boolean).join(" · ") || undefined, errorMsg: undefined, approved: false } : r));
      } catch (e) {
        const failure = e && typeof e === "object" ? e as { code?: string; requestId?: string; userMessage?: string; localPreflightRejection?: boolean } : {};
        if (failure.code === TRIAL_SOURCE_LIMIT) {
          if (owner === currentScope.current) blockedNotes.current.delete(noteKey(row));
          if (isCurrent()) {
            setRows(old => old.map(r => r.id === row.id ? { ...r, ...row } : r));
            setNotice(trialQuotaReachedMessage);
          }
          exhaustedDuringRun = true;
          break;
        }
        if (failure.code === "INVALID_INPUT" && failure.localPreflightRejection === true) {
          if (owner === currentScope.current) blockedNotes.current.delete(noteKey(row));
          if (!isCurrent()) break;
          setRows(old => old.map(r => r.id === row.id ? { ...r, status: "error", output: null, approved: false,
            errorMsg: failure.userMessage || "יש לערוך את האזכור לפני בדיקה נוספת." } : r));
          continue;
        }
        const requestId = failure.requestId;
        const message = failure.userMessage || "ההפקה לא הושלמה. לא ננסה שוב אוטומטית.";
        if (owner === currentScope.current) {
          blockedNotes.current.set(noteKey(row), { requestId, message });
          // Preserve the duplicate-request guard across reset, but never update a new
          // document's UI from a stale callback, even if the source text is identical.
        }
        if (!isCurrent()) break;
        setRows(old => old.map(r => r.id === row.id ? { ...r, status: "error", output: null, bookEditionChoice: undefined, foreignChoice: undefined, retryChoice: undefined, requestId, errorMsg: message, approved: false } : r));
      }
    }
    if (isCurrent()) {
      if(!stopBatch.current&&!exhaustedDuringRun&&onlyId===undefined&&selected.length){
        const first = selected[0].noteId;
        setReviewSelection(old => old.id ? old : { id: first, visited: new Set([...old.visited, first]) });
        setBatchDone(true);
      }
      if(stopBatch.current)setNotice("הבדיקה נעצרה; בקשות נוספות לא נשלחו.");stopBatch.current=false;setBatchProgress(null);lock.current = false; setBusy(false); }
  };

  /** Apply a choice between foreign rulings/reports from the records already found. No request is sent. */
  const selectChoice = async (id: number, optionId: string) => {
    if (lock.current || !session) return;
    const row = rows.find(r => r.id === id);
    const choice = row?.foreignChoice;
    if (!row || !choice) return;
    const current = row.manualDraft ?? row.input;
    const outcome = selectForeignCaseChoice(choice, optionId, [current, normalizeAbbreviations(current)], WORD_HOST);
    if (outcome.kind !== "resolved") {
      setRows(old => old.map(r => r.id === id && r.foreignChoice === choice ? { ...r, bookEditionChoice: undefined, foreignChoice: undefined, status: "warning", warningMsg: outcome.kind === "stale"
        ? "הנוסח השתנה מאז שהוצגו האפשרויות, ולכן הבחירה בוטלה. יש לבדוק את האזכור שוב."
        : "לא ניתן היה להשתמש באפשרות שנבחרה. יש לבדוק את האזכור שוב." } : r));
      return;
    }
    const res = outcome.resolution;
    if (res.foreignChoice) {
      // The chosen ruling still has parallel reports: ask again, from the same records.
      setRows(old => old.map(r => r.id === id && r.foreignChoice === choice ? { ...r, foreignChoice: res.foreignChoice, status: "warning", warningMsg: res.warningMsg } : r));
      return;
    }
    const citation = res.citation;
    if (!citation.trim() || hasMultipleSourceSignals(citationTextOnly(citation)) || isUnboundRepeatReference(citationTextOnly(citation))) {
      setRows(old => old.map(r => r.id === id && r.foreignChoice === choice ? { ...r, bookEditionChoice: undefined, foreignChoice: undefined, output: null, status: "error", approved: false, errorMsg: "לא ניתן היה להשתמש באפשרות שנבחרה. ההערה תישאר ללא שינוי." } : r));
      return;
    }
    lock.current = true; setBusy(true);
    const version = epoch.current;
    const owner = scope;
    try {
      const styleIssue = await checkStyledFootnote(session, { id: row.noteId, originalText: row.originalText, start: row.start, end: row.end, replacement: citation, approved: true },
        protectedSpans.filter(p => p.noteId === row.noteId).map(p => ({ ...p, id: p.noteId, originalText: row.originalText })));
      if (version !== epoch.current || owner !== currentScope.current) return;
      setRows(old => old.map(r => r.id === id && r.foreignChoice === choice ? { ...r, output: citation, fullOutput: citation, repeatProposal: false, needsStyleRevalidation: false, manualDraft: undefined, styleIssue,
        bookEditionChoice: undefined, foreignChoice: undefined, completion: res.completion, pastedCitation: res.pastedCitation, status: row.classification?.warning ? "warning" : res.status,
        detectedType: res.sourceType ?? r.detectedType, warningMsg: [res.warningMsg, row.classification?.warning].filter(Boolean).join(" · ") || undefined, errorMsg: undefined, approved: false } : r));
    } finally { if (version === epoch.current) { lock.current = false; setBusy(false); } }
  };

  const selectEdition = async (id: number, optionId: string) => {
    if (lock.current || !session) return;
    const row = rows.find(r => r.id === id);
    const choice = row?.bookEditionChoice;
    if (!row || !choice) return;
    const current = row.manualDraft ?? row.input;
    const outcome = selectBookEditionChoice(choice, optionId, choice.rawInput === current ? current : normalizeAbbreviations(current), WORD_HOST);
    if (outcome.kind !== "resolved") {
      setRows(old => old.map(r => r.id === id && r.bookEditionChoice === choice ? { ...r, bookEditionChoice: undefined, output: null, approved: false, status: "warning", warningMsg: outcome.kind === "stale"
        ? "הנוסח השתנה מאז שהוצגו האפשרויות, ולכן הבחירה בוטלה. יש לבדוק את האזכור שוב."
        : "לא ניתן היה להשתמש באפשרות שנבחרה. יש לבדוק את האזכור שוב." } : r));
      return;
    }
    const res = outcome.resolution;
    const citation = res.citation;
    if (!citation.trim() || hasMultipleSourceSignals(citationTextOnly(citation)) || isUnboundRepeatReference(citationTextOnly(citation))) {
      setRows(old => old.map(r => r.id === id && r.bookEditionChoice === choice ? { ...r, bookEditionChoice: undefined, output: null, status: "error", approved: false, errorMsg: "לא ניתן היה להשתמש באפשרות שנבחרה. ההערה תישאר ללא שינוי." } : r));
      return;
    }
    lock.current = true; setBusy(true);
    const version = epoch.current;
    const owner = scope;
    try {
      const styleIssue = await checkStyledFootnote(session, { id: row.noteId, originalText: row.originalText, start: row.start, end: row.end, replacement: citation, approved: true },
        protectedSpans.filter(p => p.noteId === row.noteId).map(p => ({ ...p, id: p.noteId, originalText: row.originalText })));
      if (version !== epoch.current || owner !== currentScope.current) return;
      setRows(old => old.map(r => r.id === id && r.bookEditionChoice === choice ? { ...r, output: citation, fullOutput: citation, repeatProposal: false, needsStyleRevalidation: false, manualDraft: undefined, styleIssue,
        bookEditionChoice: undefined, completion: res.completion, pastedCitation: res.pastedCitation, status: row.classification?.warning ? "warning" : res.status,
        detectedType: res.sourceType ?? r.detectedType, warningMsg: [res.warningMsg, row.classification?.warning].filter(Boolean).join(" · ") || undefined, errorMsg: undefined, approved: false } : r));
    } finally { if (version === epoch.current) { lock.current = false; setBusy(false); } }
  };

  /** A choice without records: one new, user-initiated check for the chosen option or country. */
  const selectRetry = (id: number, pick: { kind: "israeli"; selection: string } | { kind: "country"; country: "us" | "uk" }) => {
    if (lock.current) return;
    const row = rows.find(r => r.id === id);
    const choice = row?.retryChoice;
    if (!row || !choice || row.status === "error") return;
    if (pick.kind === "israeli") {
      if (choice.kind !== "israeli" || !choice.options.some(o => o.selection === pick.selection)) return;
      void generate(id, { rawInput: pick.selection, resultSelection: true });
      return;
    }
    if (choice.kind !== "country" || !choice.countries.some(c => c.country === pick.country)) return;
    // The country answer is an explicit classification choice (shown in the source box) for this card only.
    const text = row.manualDraft ?? row.input;
    const record = applyOverride(reconcileRecord(row.classificationRecord, `word:${row.id}`, text), quickOverride("case", pick.country));
    const plan = planGeneration(record, text);
    if (!plan) return;
    void generate(id, { patch: { classification: plan, classificationRecord: record } });
  };

  const download = async () => {
    if (!session || lock.current) return;
    const approved = rows.filter(r => r.approved && r.output && r.status !== "error" && r.end > r.start);
    if (!approved.length) return;
    lock.current = true; setBusy(true); setError("");
    const version = epoch.current;
    const owner = scope;
    try {
      const protectedRecords=protectedSpans.map(p=>({...p,id:p.noteId,originalText:session.notes.find(n=>n.id===p.noteId)!.text}));
      const grouped = new Map<string,typeof approved>();
      for(const row of approved)grouped.set(row.noteId,[...(grouped.get(row.noteId)??[]),row]);
      const safe:typeof approved=[];const skippedIds:string[]=[];
      for(const [id,group] of grouped){
        const patches=group.map(r=>({id:r.noteId,originalText:r.originalText,start:r.start,end:r.end,replacement:r.output!,approved:true}));
        if(await checkStyledFootnotes(session,patches,protectedRecords.filter(p=>p.id===id)))skippedIds.push(id);else safe.push(...group);
      }
      if(version!==epoch.current||owner!==currentScope.current)return;
      if(skippedIds.length)setRows(old=>old.map(r=>skippedIds.includes(r.noteId)?{...r,approved:false,styleIssue:"לא ניתן לשמור את ההערה בבטחה; היא נשארה ללא שינוי."}:r));
      if(!safe.length){setError('לא ניתן לשמור את ההערות שאושרו בבטחה; הן נשארו ללא שינוי.');return;}
      const bytes=await embedStyledFootnotes(session,safe.map(r=>({id:r.noteId,originalText:r.originalText,start:r.start,end:r.end,replacement:r.output!,approved:true})),protectedRecords);
      if (version !== epoch.current || owner !== currentScope.current) return;
      const blob = new Blob([new Uint8Array(bytes)], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a"); link.href = url;
      link.download = filename.replace(/\.docx$/i, "") + "-ReLex.docx";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`הוכן עותק עם ${safe.length} תיקונים שאושרו.${skippedIds.length ? ` הערות ${skippedIds.map(id=>{const index=noteOrder.findIndex(n=>n.id===id),number=noteOrder[index]?.number;return number==null?`במיקום ${index+1} (מספר Word לא ידוע)`:`מספר ${number}`;}).join(", ")} נשארו ללא שינוי כי לא ניתן היה לשמר אותן בבטחה.` : ""} פתחו ב־Word ובדקו את המסמך לפני שימוש.`);
    } catch (e) { if (version === epoch.current) setError(e instanceof Error ? e.message : "לא ניתן להטמיע את התיקונים."); }
    finally { if (version === epoch.current) { lock.current = false; setBusy(false); } }
  };

  const isSafeToApprove = (r: Row) => !r.bookEditionChoice && !r.approved && !!r.output && r.status === "valid" && !r.warningMsg && !r.styleIssue && !r.needsStyleRevalidation && !r.repeatProposal && r.end > r.start;
  const safeCount = rows.filter(isSafeToApprove).length;
  const pendingCount = rows.filter(r => !r.approved && r.output && r.status !== "error").length;
  const approvedCount = rows.filter(r => r.approved && r.output && r.status !== "error").length;
  const preview = (noteId: string, text: string) => {
    let marked='';let cursor=0;
    for(const row of rows.filter(r=>r.noteId===noteId&&r.approved&&r.output&&r.status!=="error").sort((a,b)=>a.start-b.start)){
      marked+=escapeCitationLiteral(text.slice(cursor,row.start))+row.output!;cursor=row.end;
    }
    return marked+escapeCitationLiteral(text.slice(cursor));
  };
  const knownOrder = session?.documentOrder ?? [];
  const knownIds = new Set(knownOrder.map(item=>item.id));
  const noteOrder = session ? [...knownOrder,...[...session.notes,...(session.skippedNotes??[])].filter(n=>!knownIds.has(n.id)).map(n=>({id:n.id,number:null}))] : [];
  const eligibleRows = rows.filter(row => row.input.trim()
    && !row.output && row.status !== "error" && !row.bookEditionChoice && !row.foreignChoice && !row.retryChoice && !blockedNotes.current.has(noteKey(row)));
  const readyRows = eligibleRows.filter(row => !sourceQuota || (!sourceQuota.loading && selectedSourceIds.has(row.sourceId)));
  const wordQuotaOverflow = !!sourceQuota && !sourceQuota.loading && eligibleRows.length > quotaLimit;
  const readyCount=readyRows.length;
  const goToStep = (next: number) => {
    if (lock.current) return;
    if(inputEditor){setError("שמרו או בטלו את עריכת הקלט לפני מעבר לשלב אחר.");return;}
    setStep(next); setSelection(null); setEditingRow(null); setError(""); setNotice("");
  };
  return <section aria-label="תיקון הערות שוליים במסמך Word" dir="rtl" className="overflow-hidden rounded-2xl border border-border bg-card text-foreground">
    <AlertDialog open={active && resetOpen} onOpenChange={setResetOpen}>
      <AlertDialogContent dir="rtl">
        <AlertDialogHeader>
          <AlertDialogTitle>לבטל את העבודה ולאפס את המסמך?</AlertDialogTitle>
          <AlertDialogDescription>
            הסימונים והתיקונים יימחקו מהמסך. קובץ ה־Word המקורי לא ישתנה. לא יישלחו בקשות נוספות;
            בקשה שכבר נשלחה עשויה להסתיים ולהיספר במכסה, אבל תוצאתה לא תיכנס למסמך חדש.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>המשך בעבודה</AlertDialogCancel>
          <AlertDialogAction onClick={clear}>אפס מסמך</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <header className="space-y-2 border-b border-border p-4 sm:p-6">
      <h3 className="text-xl font-bold">בדיקת הערות שוליים במסמך Word</h3>
      <p className="text-sm leading-6 text-muted-foreground">העלו מסמך Word, המערכת תסרוק את הערות השוליים, תבדוק את האזכורים לפי הכללים ותאפשר לכם לאשר את התיקונים לפני הורדת קובץ מעודכן.</p>
    </header>
    <nav aria-label="שלבי תיקון המסמך" className="border-b border-border bg-muted/30 p-3 sm:px-6">
      <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {steps.map((label, index) => <li key={label}>
          <button type="button" aria-current={step === index ? "step" : undefined}
            disabled={busy || (index > 0 && !session) || (index === 2 && !session?.notes.length) || (index === 3 && !approvedCount)}
            onClick={() => goToStep(index)} className={`flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-2 text-right text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 ${step === index ? "bg-primary/10 font-semibold text-primary" : "text-muted-foreground"}`}>
            <span aria-hidden="true" className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs ${step === index ? "bg-primary text-primary-foreground" : "border border-border bg-background"}`}>{index + 1}</span>{label}
          </button>
        </li>)}
      </ol>
    </nav>
    <div className="space-y-5 p-4 sm:p-6">
      <input ref={inputRef} aria-label="מסמך DOCX" type="file" accept=".docx" disabled={busy} tabIndex={-1}
        onChange={event => void importFile(event.target.files?.[0])} className="hidden" />
      {(session || busy) && <div className={`flex flex-col gap-3 rounded-xl border p-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between ${step === 1 ? "border-primary/30 bg-primary/5" : "border-border bg-muted/20"}`}>
        <div className="min-w-0 w-full sm:w-auto sm:flex-1"><p className="text-xs text-muted-foreground">{filename ? "המסמך שנבחר" : "קוראים את המסמך…"}</p><p dir="auto" className="break-all text-sm font-semibold">{filename}</p></div>
        <div className="flex flex-wrap gap-2">
          {step === 1
            ? <button type="button" className={primaryButton} disabled={busy || !session?.notes.length} onClick={() => goToStep(2)}>המשך לבדיקה</button>
            : <button type="button" className={button} disabled={busy} onClick={() => inputRef.current?.click()}>החלפת מסמך</button>}
          <button type="button" className={button} onClick={() => setResetOpen(true)}>ביטול עבודה והתחלה מחדש</button>
        </div>
        <p className="w-full text-xs text-muted-foreground">{step === 1 ? "ביטול העבודה ימחק את הסימונים והתיקונים מהמסך." : "החלפה או סגירה ימחקו את הסימונים והתיקונים מהמסך."} הקובץ המקורי לא ישתנה.</p>
      </div>}
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900">{notice}</p>}
      <h4 ref={stepHeading} tabIndex={-1} className="text-lg font-semibold outline-none">{steps[step]}</h4>
      {step === 0 && <div className="space-y-4">
        <div className="space-y-4 rounded-xl border-2 border-dashed border-primary/25 bg-primary/5 px-4 py-8 text-center">
          <p className="font-medium">בחרו מסמך Word עם הערות שוליים</p>
          <p className="text-sm text-muted-foreground">קובץ DOCX, עד {fileLimit.mb} MB. קריאת המסמך מתבצעת במכשיר.</p>
          <button type="button" className={primaryButton} disabled={busy} onClick={() => inputRef.current?.click()}>{session ? "בחירת מסמך אחר" : "בחירת מסמך Word"}</button>
        </div>
        {session && <button type="button" className={button} disabled={busy} onClick={() => goToStep(1)}>המשך עם המסמך שנבחר</button>}
      </div>}
      {session && step > 0 && <>
        <details className="rounded-lg border border-border px-3 py-2 text-sm">
          <summary className="cursor-pointer py-1 focus-visible:outline focus-visible:outline-2">פרטי המסמך · {session.notes.length} הערות לבדיקה{session.skippedNotes?.length ? ` · ${session.skippedNotes.length} נשארו ללא שינוי` : ""}</summary>
          <div className="space-y-2 pt-3 text-muted-foreground">
            <p>סדר ההערות כאן הוא סדר הופעתן במסמך; הוא עשוי להיות שונה מהמספר שמוצג ב־Word.</p>
            {session.skippedNotes?.map(skipped => <p key={skipped.id}>הערה במזהה פנימי {skipped.id}: {skipped.reason}</p>)}
            <p>אפשר לתקן אזכור בתוך פסקה אחת. שדות בתוך הערות, שינויים במעקב והערות סיום אינם נתמכים. שדות תוכן עניינים והפניות עמוד בגוף המסמך מותרים רק במבנים שנבדקו.</p>
            {session.warnings?.map((warning, index) => <p key={`document-warning-${index}`}>{warning}</p>)}
          </div>
        </details>
        {!session.notes.length && <p>לא נמצאו הערות שאפשר לערוך בבטחה. המסמך נשאר ללא שינוי. אפשר לבחור מסמך אחר.</p>}
        {step === 1 && <p className="text-sm leading-6">אין חובה לסמן דבר. <strong>בלי סימוני הסבר, כל תוכן ההערה נשלח למנוע האזכור.</strong> אם יש דברי הסבר, סמנו אותם כדי שלא יישלחו ולא ישתנו. הערות שדורשות פיצול בטוח יישארו ללא שינוי.</p>}
        {step === 2 && <div className="space-y-3 rounded-xl bg-primary/5 p-4">
          {sourceQuota && (sourceQuota.loading || quotaLimit <= 1 || wordQuotaOverflow) && <div role="status" className="space-y-1 text-sm">
            <p className="font-semibold">{sourceQuota.loading ? "בודקים את המכסה הזמינה…"
              : quotaLimit === 0 ? "המכסה החינמית הסתיימה. התוצאות שכבר הופקו זמינות לאישור ולהורדה."
              : quotaLimit === 1 ? "נותר אזכור אחד בחינם."
              : `נותרו ${quotaLimit} מקורות במכסה החינמית.`}</p>
            {wordQuotaOverflow && quotaLimit > 0 && <p>יש במסמך יותר מקורות ממה שאפשר לבדוק עכשיו. תוכלו לבחור אילו מקורות לבדוק. השאר יישארו ללא שינוי בקובץ Word.</p>}
          </div>}
          <p className="text-sm">מתוכננות עד {readyCount} בקשות למקורות מתוך {new Set(readyRows.map(r=>r.noteId)).size} הערות. דברי הסבר מוגנים אינם נשלחים. {sourceQuota ? "כל מקור שנבחר נספר בנפרד, גם כשיש כמה מקורות באותה הערה." : "אין כאן הבטחה למספר חיובים: המנוע הקיים קובע את פעולות האיתור וההשלמה ואת השימוש במכסת החשבון."}</p>
          <button type="button" className={primaryButton} disabled={busy || !readyCount} onClick={() => void generate()}>{busy ? "הבדיקה מתבצעת…" : readyCount ? `בדוק ${readyCount} מקורות` : "אין הערות נוספות לבדיקה"}</button>
          {batchProgress && <div role="status" aria-live="polite"><p>{batchProgress.stopping?"העצירה מתבצעת; בקשה שכבר נשלחה תושלם ועשויה להשתמש במכסת החשבון. לא יישלחו בקשות נוספות.":`בודקים מקור ${batchProgress.current} מתוך ${batchProgress.total}.`}</p><button type="button" className={button} disabled={batchProgress.stopping} onClick={()=>{stopBatch.current=true;setBatchProgress(old=>old?{...old,stopping:true}:old);}}>עצור שליחת בקשות נוספות</button>
            <button type="button" className={button} onClick={() => setResetOpen(true)}>בטל בדיקה ואפס מסמך</button>
          </div>}
          {batchDone && !busy && <div role="status" className="rounded-lg border border-primary/30 bg-background p-3 text-sm">
            <p className="font-semibold">בדיקת ההערות הושלמה – {pendingCount} הצעות ממתינות לאישור.</p>
            <p>בחרו הערה מהרשימה כדי להשוות ולאשר את ההצעות לפני ההורדה.</p>
          </div>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={busy || !safeCount} onClick={()=>{
              if(lock.current)return;
              setRows(old=>old.map(r=>isSafeToApprove(r)?{...r,approved:true}:r));
              setNotice(`${safeCount} תיקונים ללא אזהרות אושרו. תיקונים עם אזהרה או בעיה נשארו לאישור ידני.`);
            }}>אשר את כל התיקונים ללא אזהרות ({safeCount})</button>
          </div>
          <button type="button" className={button} disabled={busy || !rows.some(r=>r.output && r.status!=="error")} onClick={()=>{
            setRows(old=>proposeWordRepeats(session,old,protectedSpans));
            setNotice("הצעות לאזכור חוזר מוצגות בכרטיסים ודורשות אישור. כשזהות המקור, ההקשר או המספור אינם ידועים, נשאר הנוסח המלא. שינוי בהערה קודמת מבטל אישורים תלויים.");
          }}>הצע אזכורים חוזרים לבדיקה</button>

        </div>}
        {step === 3 && <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-950">
          <p className="text-lg font-semibold">{approvedCount} תיקונים אושרו להורדה</p>
          <p className="text-sm leading-6">רק התיקונים שאישרתם ייכנסו לעותק החדש. {rows.length - approvedCount > 0 && `${rows.length - approvedCount} אזכורים שלא אושרו יישארו כפי שהם. `}הקובץ המקורי לא ישתנה.</p>
          <button type="button" className={primaryButton} disabled={busy || !approvedCount} onClick={() => void download()}>הורדת עותק מתוקן ({approvedCount} תיקונים)</button>
          <p className="text-sm">פתחו את העותק ב־Word ובדקו את הנוסח והעיצוב לפני שימוש.</p>
        </div>}
        {(step === 1 || step === 2 || step === 3) && (() => {
          const compact = step === 2;
          const notes = noteOrder.map((entry,position)=>{
            const note=session.notes.find(n=>n.id===entry.id);const skipped=session.skippedNotes?.find(n=>n.id===entry.id);
            const label=entry.number === null ? `הערה במיקום ${position+1} · מספר Word לא ידוע` : `הערת שוליים ${entry.number}`;
            if(!note)return { item: <li key={entry.id} className="rounded-xl border p-3"><h5 className="font-semibold">{label}</h5><p className="break-words text-sm">נשארת ללא שינוי: {skipped?.reason ?? "לא ניתן לערוך את ההערה בבטחה."}</p></li>, detail: null };
            const noteRows=rows.filter(row=>row.noteId===note.id);const activePlan=inputEdits[note.id]===undefined?mapWordSources(note,protectedSpans.filter(span=>span.noteId===note.id)):mapEditedWordInput(note,inputEdits[note.id],protectedSpans.filter(span=>span.noteId===note.id));
            const displayText=inputEdits[note.id]??note.text;
            const displayCoordinates=wordEditCoordinates(note.text,displayText);
            const expanded=compact ? reviewSelection.id === note.id : openNotes.has(note.id);const noteEditing=editingRow!==null&&protectedSpans[editingRow]?.noteId===note.id;
            const state=noteRows.some(r=>r.status==='error'||r.styleIssue)?'נשארת ללא שינוי או דורשת טיפול':noteRows.some(r=>r.approved)?'קיים תיקון שאושר':noteRows.some(r=>r.status==='loading')?'בבדיקה':noteRows.some(r=>r.output)?'ממתינה לאישור':activePlan.kind==='mapped'?'מוכנה לבדיקה':'נשארת ללא שינוי';
            const noteButton = <button type="button" aria-expanded={expanded} aria-controls={`${noteListId}-note-${position}`} className="min-h-11 w-full rounded text-right focus-visible:outline focus-visible:outline-2" onClick={()=>{
              if (compact) { selectReviewNote(expanded ? null : note.id); return; }
              setOpenNotes(old=>{const next=new Set(old);if(next.has(note.id))next.delete(note.id);else next.add(note.id);return next;});setSelection(null);setEditingRow(null);
            }}>
              <span className="block break-words font-semibold">{label} · {compact && noteRows.some(r=>r.foreignChoice || r.bookEditionChoice || r.retryChoice) ? "ממתינה לבחירה" : state}</span><span dir="auto" className={`block break-words text-sm text-muted-foreground ${compact ? "line-clamp-1" : ""}`}>{displayText.length>160?displayText.slice(0,160)+'…':displayText}</span>
            </button>;
            // Once opened, keep card-local UI (e.g. party confirmation) mounted while another note is visible.
            const detail = <div key={note.id} id={`${noteListId}-note-${position}`} role="region" aria-label={label} hidden={!expanded} className={compact ? "space-y-4 rounded-xl border border-primary/20 bg-background p-3 sm:p-4" : "space-y-4 pt-4"}>{(expanded || (compact && reviewSelection.visited.has(note.id))) && <>
              {compact && <h5 className="break-words font-semibold">{label}</h5>}
          {step === 1 && <>
            <div className="relative rounded-xl border border-border bg-background p-3">
              {inputEditor?.noteId===note.id ? <>
                <label className="block text-sm font-medium" htmlFor={`${noteListId}-edit-${position}`}>קלט לבדיקה · {label}</label>
                <textarea autoFocus id={`${noteListId}-edit-${position}`} dir="auto" className="min-h-32 w-full rounded border bg-background p-3 text-base" value={inputEditor.value} disabled={busy} onChange={e=>setInputEditor({noteId:note.id,value:e.target.value})}/>
                <p className="text-sm text-muted-foreground">ערכו את האזכור והשאירו הסברים מוגנים ללא שינוי. שמירה מבטלת תוצאות ואישורים קודמים. הקובץ המקורי לא משתנה.</p>
                <div className="flex flex-wrap gap-2"><button type="button" className={primaryButton} disabled={busy || !inputEditor.value.trim()} onClick={()=>saveInputEdit(note.id,inputEditor.value)}>שמור קלט</button><button type="button" className={button} disabled={busy} onClick={()=>{setInputEditor(null);setError("");}}>ביטול עריכת קלט</button></div>
              </> : <>
                <div className="flex items-center justify-between gap-3"><span className="text-sm font-medium">נוסח ההערה</span><button type="button" aria-label={`עריכת קלט · ${label}`} title="עריכת ההערה" className="flex min-h-11 min-w-11 items-center justify-center rounded-lg border bg-background hover:bg-muted focus-visible:outline focus-visible:outline-2" disabled={busy || blockedNotes.current.has(noteKey({noteId:note.id,originalText:note.text}))} onClick={()=>{setSelection(null);setEditingRow(null);setInputEditor({noteId:note.id,value:displayText});}}><Pencil aria-hidden="true" size={18}/></button></div>
                <WordNoteSelection key={note.id} text={displayText} number={position + 1} displayLabel={entry.number===null?`הערה במיקום ${position+1}`:`הערה ${entry.number}`} disabled={busy}
                  spans={[...noteRows.flatMap(row=>{const span=displayCoordinates.toEdited(row);return span?[{...span,kind:"citation" as const}]:[];}), ...(editedProtection(note.text,displayText,protectedSpans.filter(span=>span.noteId===note.id))??[]).map(span=>({...span,kind:"explanation" as const}))]}
                  onSelect={(start,end)=>selectSpan(note.id,start,end)} onInvalidSelection={()=>setSelection(old=>old?.noteId===note.id?null:old)} />
                {inputEdits[note.id]!==undefined&&<><p className="text-sm">הנוסח הערוך נשמר לבדיקה. סמנו הסברים שיישארו ללא שינוי; ללא סימון הסבר, אישור התוצאה יחליף את ההערה כולה בעותק החדש.</p><button type="button" className={button} disabled={busy} onClick={()=>saveInputEdit(note.id,undefined)}>חזרה לקלט המקורי · {label}</button></>}
              </>}
            </div>
            <div className="space-y-3 rounded-xl bg-muted/40 p-3">
              <p className="text-sm" role="status">{noteEditing ? "סמנו מחדש את דברי ההסבר ושמרו." : "סימון הסבר הוא רשות. הטקסט המוגן יישאר במקומו המקורי."}</p>
              {selection?.noteId === note.id && <p className="break-words text-sm"><strong>הקטע שנבחר: </strong>{note.text.slice(selection.start, selection.end)}</p>}
              <div className="flex flex-wrap gap-2">
                <button type="button" aria-label={session.notes.length>1?`${!noteEditing ? "סמן הסבר" : "שמור סימון הסבר"} · ${label}`:undefined} className={primaryButton} disabled={busy || inputEditor?.noteId===note.id || selection?.noteId !== note.id} onClick={markSelection}>{!noteEditing ? "זה טקסט הסבר — לא לשנות" : "שמור סימון הסבר"}</button>
                {noteEditing && <button type="button" className={button} disabled={busy} onClick={() => {setEditingRow(null);setSelection(null);}}>בטל שינוי</button>}
              </div>
            </div>
            {protectedSpans.map((span,index) => span.noteId === note.id && <div key={`${span.start}:${span.end}`} className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
              <p className="break-words">הסבר מוגן: {note.text.slice(span.start,span.end)}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" aria-label={`שינוי הסבר ${index+1}`} className={button} disabled={busy} onClick={() => {setEditingRow(index);setSelection(null);}}>שינוי הסימון</button>
                <button type="button" aria-label={`הסר הגנה ${index+1}`} className={button} disabled={busy} onClick={() => updateProtection(protectedSpans.filter((_,i) => i !== index),note.id)}>הסר הגנה</button>
              </div>
            </div>)}
            {noteRows.map(row => <div key={row.id} className="space-y-2">
              {row.styleIssue && <StyleIssueNotice issue={row.styleIssue} />}
            </div>)}
          </>}
          {activePlan && activePlan.kind !== "mapped" && <div role="status" className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
            <p className="font-semibold">{activePlan.kind === "protected" ? "לא נדרש שינוי" : "דורש טיפול נוסף"}</p><p>{activePlan.reason}</p>
          </div>}
          {blockedNotes.current.has(noteKey({ noteId: note.id, originalText: note.text })) && <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
            <p>יש בקשה שטרם הושלמה בהערה הזו. לא נשלח אותה שוב אוטומטית. סגירה והעלאה מחדש לא יאפשרו בדיקה נוספת לפני בירור התוצאה.</p>
            <CitationRequestStatusLink requestId={blockedNotes.current.get(noteKey({ noteId: note.id, originalText: note.text }))?.requestId} />
          </div>}
          {step === 2 && <>
            <p className="text-sm text-muted-foreground">התוצאה היא הצעה לבדיקה ולא אישור לדיוק משפטי. השוו למקור לפני אישור.</p>
            {noteRows.map(row => <div key={row.id} className="space-y-3">
              {sourceQuota && !row.output && row.status !== "error" && !row.bookEditionChoice && !row.foreignChoice && !row.retryChoice && <label className="flex min-h-11 items-center gap-3 rounded-lg border p-3 text-sm">
                <input type="checkbox" className="h-5 w-5" aria-label={`בחירת מקור ${noteRows.indexOf(row)+1} · ${label}`} checked={selectedSourceIds.has(row.sourceId)}
                  disabled={busy || sourceQuota.loading || (!selectedSourceIds.has(row.sourceId) && selectedSourceIds.size >= quotaLimit)}
                  onChange={e => { const checked = e.target.checked; setSelectedSourceIds(old => { const next = new Set(old); if (checked && next.size < quotaLimit) next.add(row.sourceId); else next.delete(row.sourceId); return next; }); }} />
                <span>מקור {noteRows.indexOf(row)+1} · {selectedSourceIds.has(row.sourceId) ? "נבחר לבדיקה" : "לא נבחר לבדיקה"}</span>
              </label>}
              {sourceQuota && !selectedSourceIds.has(row.sourceId) && !row.output && row.status !== "error" && !row.bookEditionChoice && !row.foreignChoice && !row.retryChoice ? <div className="space-y-2">
                <p className="text-xs font-medium">המקור במסמך</p>
                <p dir="auto" className="whitespace-pre-wrap break-words rounded-lg border bg-background p-3 text-sm">{row.originalText.slice(row.start, row.end)}</p>
                <div className="rounded-lg border border-dashed bg-muted/40 p-4 text-sm text-muted-foreground"><span aria-hidden="true" className="mb-2 block h-3 w-2/3 rounded bg-muted blur-[2px]" />לא נבדק במסגרת המכסה</div>
              </div> : <>

              {row.repeatProposal && <p className="rounded-lg bg-blue-50 p-3 text-sm text-blue-950">הצעה לאזכור חוזר לפי ההקשר במסמך — יש לאשר את הנוסח המוצג.</p>}
              {row.styleIssue && <StyleIssueNotice issue={row.styleIssue} />}
              {isForeignSourceType(row.sourceTypeOverride ?? row.detectedType ?? "unknown") && <fieldset disabled={busy}><ForeignSourcePicker transient
                key={`${row.id}:${row.sourceTypeOverride}:${row.classification?.effectiveKey ?? ""}`} initialRecord={row.classificationRecord} accountId={user?.id} itemKey={`word:${row.id}`} input={row.input} regenerateDisabled={busy}
                hostDetectedLabel={hostForeignLabel(row.sourceTypeOverride ?? row.detectedType)}
                onChange={({plan,record}) => {
                  if ((row.classification?.effectiveKey ?? "") !== (plan?.effectiveKey ?? "")) changeRow(row.id,{classification:plan,classificationRecord:record,output:null,status:"empty"});
                }} /></fieldset>}
              <FootnoteReviewCard cell={row} wordLabel={`מקור ${noteRows.indexOf(row)+1} בהערה הפתוחה`} wordOriginal={row.originalText.slice(row.start, row.end)} wordNeedsRevalidation={!!row.needsStyleRevalidation} wordApprovalDisabled={!!row.styleIssue || !!row.bookEditionChoice} disabled={busy}
                newRequestDisabled={!!sourceQuota && (sourceQuota.loading || quotaLimit === 0)} regenerationDisabled={row.status === "error" || blockedNotes.current.has(noteKey(row))} hideRemove
                wordCheckText={row.manualDraft ?? row.input}
                // The document text stays bound to its note; an edit only changes what the next check sends.
                onInputChange={(id, value) => changeRow(id, { manualDraft: value === row.input ? undefined : value, output: null, status: "empty", warningMsg: undefined, needsStyleRevalidation: false, styleIssue: null })}
                onOutputChange={(id, output) => changeRow(id, { output, manualDraft:citationTextOnly(output), needsStyleRevalidation:true,styleIssue:null })}
                onSourceTypeChange={(id, sourceTypeOverride) => changeRow(id, { sourceTypeOverride, classification:null, classificationRecord:undefined, output: null, status: "empty" })}
                onApproveToggle={(id,approved)=>{if(!lock.current)setRows(old=>{
                  const changed=old.find(r=>r.id===id);if(!changed)return old;
                  return invalidateWordDependents(old,session.notes.map(n=>n.id),changed.noteId,changed.start).map(item=>item.id===id?{...item,approved:!item.bookEditionChoice&&!item.needsStyleRevalidation&&!item.styleIssue&&!!item.output&&item.status!=="error"&&approved}:item);
                });}}
                onRegenerate={id => { if (rows.find(item => item.id === id)?.status !== "error") void generate(id); }} onRemove={() => {}}
                onSelectBookEdition={(id, optionId) => void selectEdition(id, optionId)} onSelectForeignChoice={(id, optionId) => void selectChoice(id, optionId)} onSelectRetry={selectRetry} />
              </>}
            </div>)}
          </>}
          {step >= 2 && <details open={step === 3} className="rounded-xl border border-border p-3 text-sm" key={`preview-${step}-${note.id}`}>
            <summary className="cursor-pointer py-1 font-medium focus-visible:outline focus-visible:outline-2">כך תיראה ההערה בעותק החדש</summary>
            <p className="mt-2 text-muted-foreground">מוצגים רק תיקונים שאושרו.</p>
            <pre aria-label={`תצוגת ${entry.number===null?`הערה במיקום ${position+1}`:`הערה ${entry.number}`}`} dir={lineDirection(preview(note.id, note.text))} className="mt-3 whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-3 text-start font-sans text-base leading-7"><FormattedCitation text={preview(note.id, note.text)} /></pre>
          </details>}
              </>}</div>;
            return {
              item: <li key={note.id} className={`min-w-0 rounded-xl border p-3 ${compact && expanded ? "border-primary/40 bg-primary/5" : "border-border"}`}>{noteButton}{!compact && detail}</li>,
              detail: compact ? detail : null,
            };
          });
          const list = <ol aria-label="רשימת הערות שוליים" className={compact ? "min-w-0 space-y-2" : "space-y-3"}>{notes.map(note=>note.item)}</ol>;
          if (!compact) return list;
          return <div style={{ containerType: "inline-size" }}>
            <div className="word-compact-review grid items-start gap-4">
              <div className="word-compact-list max-h-[42vh] min-w-0 overflow-y-auto p-1">{list}</div>
              <div className="word-compact-detail min-w-0">
                {!reviewSelection.id && <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">בחרו הערה כדי לראות את הנוסח הקיים ואת התיקונים המוצעים.</p>}
                {notes.map(note=>note.detail)}
              </div>
            </div>
          </div>;
        })()}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <button type="button" className={button} disabled={busy} onClick={() => goToStep(step - 1)}>חזרה ל{steps[step - 1]}</button>
          {step === 1 && <button type="button" className={primaryButton} disabled={busy || !session.notes.length} onClick={() => goToStep(2)}>המשך לבדיקת ההערות</button>}
          {step === 2 && <button type="button" className={primaryButton} disabled={busy || !approvedCount} onClick={() => goToStep(3)}>המשך להורדה · {approvedCount} אושרו</button>}
        </footer>
      </>}
    </div>
  </section>;
}
