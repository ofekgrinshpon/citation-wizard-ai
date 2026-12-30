import { supabase } from "@/integrations/supabase/client";
import { detectSourceType } from "@/data/abbreviations";
import { CHAT_HOST, foreignFreeformSourceType, planCitationEvidence, planLocalCitation, planTypedRequest } from "@/lib/citationPlanner";
import { isEuRegulation, validateQuickParts, type QuickPart } from "../../supabase/functions/_shared/quickSplit";
import type { QuickReviewResult } from "@/components/QuickCitationReview";

export type QuickReceipt = {
  raw:string; groupId:string; parts:QuickPart[]; results:QuickReviewResult[];
  requests:(string|null)[]; combined:string; reserved:number;
};
const statuses = {succeeded:"success",pending:"pending",unknown:"pending",failed:"failed",preserved:"unresolved",linked:"linked"} as const;
type Item = QuickPart & {status:keyof typeof statuses; index:number; output:string; charged:number; requestId:string|null};
type Wire = {ok:boolean;error?:string;raw:string;groupId:string;projectId:string|null;output:string;items:Item[];
  parts?:QuickPart[]; charged:number;reserved:number};
export function decodeQuickReceipt(data:Wire, groupId:string, projectId:string|null, original?:{raw:string;parts:QuickPart[]}):QuickReceipt {
  const bad = new Error("INVALID_QUICK_RESULT");
  if (data?.ok!==true || data.groupId!==groupId || data.projectId!==projectId ||
      !Array.isArray(data.items) || typeof data.raw!=="string" || data.items.some((item,i)=>
        !item || item.index!==i || !Object.prototype.hasOwnProperty.call(statuses,item.status) || !item.output?.trim() ||
        ![0,1].includes(item.charged) || (item.charged && item.status!=="succeeded") ||
        (item.kind!=="source" && !["preserved","linked"].includes(item.status)) ||
        (item.status==="failed" && !item.requestId?.startsWith("quick-item:")))) throw bad;
  const parts = data.items.map(({text,kind})=>({text,kind}));
  if (!validateQuickParts(data.raw,parts) || (original && (original.raw!==data.raw ||
      original.parts.length!==parts.length || parts.some((p,i)=>p.text!==original.parts[i].text || p.kind!==original.parts[i].kind))) ||
      data.output!==data.items.map(i=>i.output).join("; ") ||
      data.charged!==data.items.reduce((sum,i)=>sum+i.charged,0) ||
      !Number.isInteger(data.reserved) || data.reserved<0 ||
      data.reserved>data.items.filter(i=>statuses[i.status]==="pending").length) throw bad;
  return {groupId,parts,raw:data.raw,combined:data.output,reserved:data.reserved,
    requests:data.items.map(i=>i.requestId),
    results:data.items.map(i=>({status:statuses[i.status],output:i.output,charged:i.charged}))};
}

// Use the existing source-specific planner only after the split is confirmed.
// These are hints, never precomputed output or a caller-controlled price.
export function quickHint(part:QuickPart) {
  if (part.kind!=="source") return null;
  const raw = part.text;
  if (isEuRegulation(raw)) return {type:"foreign"};
  const type = foreignFreeformSourceType(raw) ?? detectSourceType(raw);
  const input = {evidence:planCitationEvidence(raw,null),sourceType:type,input:raw,isPinpoint:false,manual:false};
  // Preserve decisions are terminal. An absent lookup alone would route the
  // same text through the legacy formatter and reserve a unit for it.
  if (input.evidence.preserve) return {type,preserve:true};
  const local = planLocalCitation(input,CHAT_HOST);
  if (local.origin === "preserve") return {type,preserve:true};
  const statutePrep = "statutePrep" in local ? local.statutePrep : null;
  const {foreignLookup} = planTypedRequest({...input,statutePrep,canonicalRaw:raw},CHAT_HOST);
  return {type,lookup:foreignLookup};
}

export async function quickCall(userId:string, projectId:string|null, body:Record<string,unknown>, current:()=>boolean) {
  const session = async () => {
    const {data,error} = await supabase.auth.getSession();
    if (error || !data.session || data.session.user.id!==userId || !current()) throw new Error("STALE");
    return data.session;
  };
  const account = await session();
  const {data,error} = await supabase.functions.invoke<Wire>("citation-chat",{
    headers:{Authorization:"Bearer "+account.access_token},
    body:{quickGroup:{...body,projectId,version:1},telemetryRequestId:crypto.randomUUID()},
  });
  await session();
  if (error || !data) throw new Error("QUICK_OUTCOME_UNKNOWN");
  return data;
}

// Scope the handle by account and project. Store only an opaque handle and a
// digest, never the pasted sources, output or a reusable authorization token.
export async function bindQuickRequest(scope:string, raw:string, parts:QuickPart[]) {
  const bytes = new TextEncoder().encode(JSON.stringify([scope,raw,parts.map(p=>[p.text,p.kind])]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  const key = scope+":"+Array.from(digest,n=>n.toString(16).padStart(2,"0")).join("");
  const bind = () => {
    const id = localStorage.getItem(key) || crypto.randomUUID();
    localStorage.setItem(key,id);
    sessionStorage.setItem(scope,id);
    return {id,key};
  };
  return navigator.locks ? navigator.locks.request(key,bind) : bind();
}
