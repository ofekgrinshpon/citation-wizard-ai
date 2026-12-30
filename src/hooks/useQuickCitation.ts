import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { bindQuickRequest, decodeQuickReceipt, quickCall, quickHint, type QuickReceipt } from "@/lib/quickCitationApi";
import { copyCitationRich } from "@/lib/citationRichText";
import { isQuickReview, splitQuickInput, validateQuickParts, type QuickPart } from "../../supabase/functions/_shared/quickSplit";
import type { QuickCitationReviewProps } from "@/components/QuickCitationReview";

type Draft = {scope:string; raw:string; parts:QuickPart[]; receipt?:QuickReceipt;
  busy?:boolean; error?:string; waiting?:string; key?:string; fromHistory?:boolean};
type Options = {userId?:string;projectId?:string;active:boolean;onDraft:(text:string)=>void;onSettled:()=>void};
const errors:Record<string,string> = {
  INSUFFICIENT_CREDITS:"אין מספיק יחידות לכל המקורות. אפשר לחזור לקלט ולבחור פחות מקורות. לא נוכו יחידות חדשות.",
  TRIAL_EXHAUSTED:"המכסה אינה מספיקה לעיבוד כל המקורות. לא נוכו יחידות חדשות.",
  INVALID_QUICK_REQUEST:"לא ניתן לאשר את הפיצול. בדוק את המקורות ונסה שוב.",
  GROUP_NOT_FOUND:"הבקשה לא נמצאה. אפשר לבדוק שוב או לאשר מחדש את אותה בקשה.",
  QUICK_DISABLED:"עיבוד קבוצת מקורות אינו זמין כעת.",
  NO_SUGGESTION:"לא נמצאה הצעה בטוחה. אפשר לערוך את הפיצול ידנית.",
  SUGGESTION_LIMIT:"הצעות הפיצול אינן זמינות כרגע. אפשר לערוך ידנית או לנסות שוב בעוד דקה.",
};
const uncertain = "לא התקבל אישור מהשרת. בדוק את מצב הבקשה לפני ניסיון נוסף.";
export function useQuickCitation({userId,projectId,active,onDraft,onSettled}:Options) {
  const enabled = !!userId && active && import.meta.env.VITE_QUICK_CITATION_GROUPS==="1";
  const scope = enabled ? "relex:quick:1:"+userId+":"+(projectId ?? "-") : "";
  const latest = useRef(scope);
  latest.current=scope;
  const action = useRef<symbol|null>(null);
  const [draft,setDraft] = useState<Draft>();
  const visible = scope && draft?.scope===scope ? draft : undefined;
  const callback = useRef({onSettled,onDraft});
  callback.current={onSettled,onDraft};

  async function send(d:Draft, type:"suggest"|"get"|"create"|"retry", index?:number) {
    if (!userId || !scope || scope!==d.scope || action.current) return;
    const ticket = Symbol();
    action.current=ticket;
    const current = () => latest.current===scope && action.current===ticket;
    setDraft({...d,error:undefined,busy:true});
    let groupId = d.receipt?.groupId ?? d.waiting;
    let key = d.key;
    try {
      let payload:Record<string,unknown> = {action:type};
      if (type==="create") {
        if (!validateQuickParts(d.raw,d.parts)) throw new Error("INVALID_QUICK_REQUEST");
        const hints = d.parts.map(quickHint);
        const binding = await bindQuickRequest(scope,d.raw,d.parts);
        if (!current()) return;
        groupId=binding.id;
        key=binding.key;
        payload={...payload,raw:d.raw,parts:d.parts,hints};
      } else if (type==="suggest") payload.raw=d.raw;
      else if (type==="retry") {
        const retryOf = index!==undefined && d.receipt?.requests[index];
        if (!retryOf || d.receipt?.results[index!].status!=="failed") throw new Error("INVALID_QUICK_REQUEST");
        payload.retryOf=retryOf;
      }
      const data = await quickCall(userId,projectId??null,{...payload,groupId},current);
      if (!current()) return;
      if (!data.ok) throw new Error(data.error);
      if (type==="suggest") {
        if (!data.parts || !validateQuickParts(d.raw,data.parts)) throw new Error("NO_SUGGESTION");
        setDraft({...d,parts:data.parts,busy:false,error:undefined});
        toast.info("הפיצול המוצע מוכן לבדיקה. עדיין לא נוכו יחידות.");
        return;
      }
      const receipt = decodeQuickReceipt(data,groupId!,projectId??null,d.parts.length ? d : undefined);
      setDraft({...d,raw:receipt.raw,parts:receipt.parts,key,receipt,busy:false,error:undefined,waiting:undefined});
      if (!d.fromHistory) callback.current.onDraft("");
      callback.current.onSettled();
    } catch (error) {
      if (!current()) return;
      const code = (error as Error).message;
      const message = errors[code];
      if (!d.parts.length && code==="GROUP_NOT_FOUND") {
        if (sessionStorage.getItem(scope)===groupId) sessionStorage.removeItem(scope);
        setDraft(undefined);
        toast.error(errors.GROUP_NOT_FOUND);
      } else if (type==="suggest" || !groupId || message) {
        // A missing GET might only be racing an unacknowledged create. Only a
        // definitive tombstone returned by create permits a new ID on approval.
        const deleted = type==="create" && code==="GROUP_NOT_FOUND";
        if (type==="create" && message && sessionStorage.getItem(scope)===groupId) sessionStorage.removeItem(scope);
        if (deleted && key && localStorage.getItem(key)===groupId) localStorage.removeItem(key);
        setDraft({...d,busy:false,waiting:code==="GROUP_NOT_FOUND"?undefined:d.waiting,
          error:deleted ? "הבקשה הקודמת נמחקה. אישור נוסף ייצור בקשה חדשה לפי המכסה המוצגת."
            : message ?? (type==="suggest" ? errors.NO_SUGGESTION : "לא ניתן היה להכין את הבקשה לשמירה בטוחה.")});
      } else {
        setDraft({...d,busy:false,key,waiting:groupId,error:uncertain});
      }
    } finally { if (current()) action.current=null; }
  }

  function reviewGroup(groupId:string) {
    if (!enabled || action.current) return;
    void send({scope,raw:"",parts:[],waiting:groupId,fromHistory:true},"get");
  }
  const restore = useRef(reviewGroup);
  restore.current = reviewGroup;
  useEffect(()=>{
    setDraft(undefined);
    if (scope) {
      try {
        const previous = sessionStorage.getItem(scope);
        if (previous) restore.current(previous);
      } catch { /* A new paid submission requires writable storage. */ }
    }
    return ()=> { action.current=null; };
  },[scope]);
  const show = (raw:string) => {
    if (!enabled) return false;
    if (action.current || visible) return true;
    const parts=splitQuickInput(raw);
    if (!isQuickReview(raw,parts)) return false;
    setDraft({scope,raw,parts});
    return true;
  };
  const review:QuickCitationReviewProps|undefined = visible && {
    raw:visible.raw,parts:visible.parts,busy:!!visible.busy,error:visible.error,
    combined:visible.waiting ? "" : visible.receipt?.combined ?? "",
    reserved:visible.waiting ? undefined : visible.receipt?.reserved,
    results:visible.waiting ? visible.parts.map(()=>({status:"pending" as const,output:"",charged:0})) : visible.receipt?.results,
    onConfirm:()=>void send(visible,"create"),
    onChange:parts=>setDraft({...visible,parts,error:undefined}),
    onRefresh:()=>void send(visible,"get"),
    onRetry:index=>void send(visible,"retry",index),
    onSuggest:visible.raw.length<=6000 && visible.parts.some(p=>p.kind==="unknown") ? ()=>void send(visible,"suggest") : undefined,
    onCopy:()=>{ if (visible.receipt) void copyCitationRich(visible.receipt.combined)
      .then(()=>toast.success("הועתק ללוח")).catch(()=>toast.error("שגיאה בהעתקה")); },
    onCancel:()=>{
      if (action.current) return;
      if (!visible.receipt && !visible.fromHistory) onDraft(visible.raw);
      try {
        // Keep a retryable/unconfirmed request bound even after the card closes.
        if (!visible.waiting && visible.receipt?.results.every(i=>i.status!=="pending")) {
          if (sessionStorage.getItem(scope)===visible.receipt.groupId) sessionStorage.removeItem(scope);
          if (visible.key && visible.receipt.results.every(i=>i.status!=="failed") &&
              localStorage.getItem(visible.key)===visible.receipt.groupId) localStorage.removeItem(visible.key);
        }
      } finally { setDraft(undefined); }
    },
  };
  return {enabled,review,show,reviewGroup};
}
