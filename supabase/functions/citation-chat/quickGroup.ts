import { citationRecoveryInput, type CitationRecoveryInput } from "../_shared/citationRecovery.ts";
import { QUICK_MAX_LENGTH, QUICK_MAX_PARTS, isEuRegulation, isQuickReview, quickCutPoints, quickPartsAtOffsets, splitQuickInput, validateQuickParts, type QuickPart } from "../_shared/quickSplit.ts";
import { isIsraeliPrimaryLawInput } from "../_shared/israeliLaw/resolver.ts";
import { parseCountryLocal, renderCountryLocal } from "../_shared/citationPure/countryLocal.ts";
import { rulepackCapability } from "../_shared/citationPure/rulepack.ts";
import { prepareFreeformHandoff } from "../_shared/citationPure/freeformInterpret.ts";
import { citationTextOnly } from "../_shared/citationPure/segments.ts";
import { cleanSingleCitation, completeLegacyReferralCitation } from "./referralQualification.ts";
import { quickRecord } from "./quickRecords.ts";

export type QuickJob = { input: CitationRecoveryInput; requestId: string };
type Item = QuickPart & {index:number; requestId:string|null; output:string; status:string; charged:number};
type Claim = {index:number; requestId:string; attemptToken:string};
type Group = { ok:true; groupId:string; projectId:string|null; raw:string; output:string; items:Item[];
  plan:(CitationRecoveryInput|null)[]; claims?:Claim[]; charged:number; reserved:number };
type Failure = {ok:false; error:string};
type DispatchPermit = { ok:true; execute:boolean };
export type QuickDb = (rpc:string, args:Record<string,unknown>) => Promise<Group | Failure | DispatchPermit>;
type EngineResult = { approved?:string; candidate?:string; uncertain?:boolean };
export interface QuickServices {
  userId:string;
  db:QuickDb;
  run:(job:QuickJob)=>Promise<EngineResult>;
  verify:(raw:string, candidate:string, type:string)=>Promise<boolean>;
  propose:(raw:string, offsets:number[])=>Promise<unknown>;
  allowSuggestion?: () => Promise<boolean>;
  onSuccess?: (job: QuickJob) => Promise<unknown>;
  now?:()=>number;
}
const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const invalid: Failure = {ok:false,error:"INVALID_QUICK_REQUEST"};
const uncertain: Failure = {ok:false,error:"QUICK_OUTCOME_UNKNOWN"};
const isObject = (v:unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const validId = (s:unknown): s is string => typeof s === "string" && id.test(s);

// Only bounded routing hints are accepted. The caller never supplies a prompt,
// classification overrides, output, eligibility, costs, attempt tokens or user ID.
const labels:Record<string,string> = {
  case_law_database:"פסיקה (מאגר)",case_law_published:"פסיקה (דפוס)",basic_law:"חוק יסוד",
  primary_legislation:"חקיקה ראשית",secondary_legislation:"חקיקת משנה",
  article:"מאמר בכתב עת",article_in_book:"מאמר שפורסם בספר",book:"ספר",bill:"הצעת חוק",
  treaty:"אמנה",regulation:"תקנון",internet:"מרשתת",government_decision:"החלטות של גופים שלטוניים",
  foreign:"לועזי",foreign_book:"ספר לועזי (36.6)",foreign_journal_article:"מאמר לועזי (36.7)",
  foreign_case_us:"פסיקה אמריקנית (36.4)",foreign_case_other:"פסיקה לועזית אחרת (36.5)",
  foreign_statute_us:"חקיקה אמריקנית (36.2)",foreign_statute_uk:"חקיקה אנגלית (36.3)",
};
function plan(part:QuickPart, hint:unknown):CitationRecoveryInput|null {
  if (part.kind !== "source") return null;
  const raw = part.text;
  if (/\[(?:סיווג אוטומטי|סיווג שיפוט ידני|בחירת תוצאה|תיקון סיווג)[:\]]|══/u.test(raw)) return null;
  const proposed = isObject(hint) ? hint : {};
  // A preserve hint can only suppress work. An exact server-side catalog
  // match still goes through the normal reservation and delivery path.
  if ((isEuRegulation(raw) || proposed.preserve === true) && !quickRecord(raw)) return null;
  const type = /^[\s]*חוק[-־ ]יסוד[:\s]/.test(raw) ? "basic_law"
    : isIsraeliPrimaryLawInput(raw) ? "primary_legislation" : String(proposed.type);
  const label = Object.prototype.hasOwnProperty.call(labels, type) ? labels[type] : "";
  const foreign = proposed.lookup ?? null;
  if (foreign !== null && (!isObject(foreign) || foreign.rawInput !== raw || foreign.enabled !== true)) return null;
  const content = label ? "[סיווג אוטומטי: " + label + "]\n" + raw : raw;
  return citationRecoveryInput({messages:[{role:"user",content}],rawInput:raw,foreignLookup:foreign,batchId:null});
}

// Never accept a list, a non-citation or the last line of a multiline response.
// Legacy formatter output needs a positive shape and a separate verify-source pass.
export function quickCandidate(raw:string, content:unknown) {
  if (typeof content !== "string" || /⚠|\[חסר|(?:אין|לא נמצא) מידע/.test(content)) return null;
  const rows = content.split(/\r?\n/).map(s=>s.trim()).filter(s=>s && !/^(?:📐|🏷️|✓|שלב \d)/.test(s));
  if (rows.length !== 1 || !cleanSingleCitation(rows[0])) return null;
  const text = citationTextOnly(rows[0]);
  const numbers = raw.match(/(?<!\d)\d[\d-]*\/\d{2,4}\b/g) ?? [];
  if (numbers.some(n=>!text.includes(n))) return null;
  const source = raw.toLowerCase().match(/[\p{L}]{3,}/gu) ?? [];
  if (source.length && !source.some(w=>text.toLowerCase().includes(w))) return null;
  if (!completeLegacyReferralCitation(text) &&
      !/^(?:חוק[-־ ]יסוד[:\s].+, ס["״]ח (?:התש[א-ת"״]+\s+)?\d+|.{4,}\s+\([^()\n]*(?:18|19|20)\d{2}\)|.{5,}\shttps?:\/\/\S+)\.?$/u.test(text)) return null;
  return rows[0];
}

function view(group: Group|Failure) {
  if (group.ok === false) return {ok:false,error:group.error};
  const {groupId,projectId,raw,output,charged,reserved} = group;
  return {ok:true,groupId,projectId,raw,output,charged,reserved,
    items:group.items.map(({index,kind,text,requestId,output,status,charged})=>
      ({index,kind,text,requestId,output,status,charged}))};
}

async function execute(job:QuickJob, deps:QuickServices):Promise<{status:string; output:string|null}> {
  const failed = {status:"failed",output:null};
  const raw = job.input.rawInput!;
  let output = quickRecord(raw);
  if (!output && !job.input.foreignLookup) {
    const country = parseCountryLocal(raw);
    if (country?.complete) {
      // An enabled template can reproduce an already formatted citation exactly.
      // Check the template directly so disabled raw fallbacks never reach verification.
      if (!country.templateId || !rulepackCapability(country.family, country.jurisdiction, country.templateId).local) return failed;
      const result = renderCountryLocal(country);
      if (!cleanSingleCitation(result.citation) ||
          !await deps.verify(raw,result.citation,"לועזי").catch(()=>false)) return failed;
      output = result.citation;
    }
    if (!output) {
      const local = prepareFreeformHandoff(raw);
      if (local?.mode === "local") return failed;
    }
  }
  if (!output) {
    const result = await deps.run(job);
    if (result.uncertain) return {status:"unknown",output:null};
    if (result.approved) output = result.approved;
    else {
      const candidate = quickCandidate(raw,result.candidate);
      if (!candidate) return failed;
      const label = job.input.messages[0].content.match(/^\[סיווג אוטומטי: ([^\]]+)\]/)?.[1] ?? "";
      if (!await deps.verify(raw,candidate,label).catch(()=>false)) return failed;
      output = candidate;
    }
  }
  return cleanSingleCitation(output) ? {status:"succeeded",output} : failed;
}

export async function handleQuickGroup(value:unknown, deps:QuickServices) {
  if (!isObject(value) || value.version !== 1) return invalid;
  const {action,groupId,projectId,raw,parts,hints,retryOf} = value;
  const now = deps.now ?? Date.now;
  const started = now();
  if (action === "suggest") {
    if (typeof raw !== "string" || !raw || raw.length > 6000 || !splitQuickInput(raw).some(part => part.kind === "unknown")) return invalid;
    const allowed = quickCutPoints(raw).map(g=>g.end);
    if (!allowed.length || allowed.length > 600) return invalid;
    let permitted = false;
    try { permitted = await deps.allowSuggestion?.() === true; } catch { /* Default closed. */ }
    if (!permitted) return { ok:false, error:"SUGGESTION_LIMIT" };
    const proposed = await deps.propose(raw,allowed).catch(()=>null);
    const refined = Array.isArray(proposed) && proposed.length < QUICK_MAX_PARTS && proposed.every(n=>allowed.includes(n))
      ? quickPartsAtOffsets(raw,proposed) : null;
    return refined ? {ok:true,parts:refined} : {ok:false,error:"NO_SUGGESTION"};
  }
  if (!validId(groupId) || !(projectId === null || validId(projectId))) return invalid;
  const key = {_user_id:deps.userId,_group_id:groupId};
  const read = async () => {
    const saved = await deps.db("get_quick_group",key);
    if ("execute" in saved) return uncertain;
    return saved.ok && saved.projectId !== projectId ? invalid : saved;
  };
  try {
    let payload:{_raw:string;_parts:QuickPart[];_plan:(CitationRecoveryInput|null)[];_retry:string[]};
    if (action === "get") return view(await read());
    if (action === "retry") {
      if (typeof retryOf !== "string" || !retryOf.startsWith("quick-item:")) return invalid;
      const old = await read();
      if (old.ok === false || !old.items.some(it=>it.status === "failed" && it.requestId===retryOf)) return view(old);
      payload = {_raw:old.raw,_parts:old.items.map(({text,kind})=>({text,kind})),_plan:old.plan,_retry:[retryOf]};
    } else if (action === "create") {
      if (typeof raw!=="string" || raw.length>QUICK_MAX_LENGTH || !Array.isArray(parts) || parts.length>QUICK_MAX_PARTS ||
          !validateQuickParts(raw,parts) || !isQuickReview(raw,splitQuickInput(raw)) ||
          !Array.isArray(hints) || hints.length!==parts.length) return invalid;
      const entries:QuickPart[] = parts.map(({text,kind})=>({text,kind}));
      payload = {_raw:raw,_parts:entries,_plan:entries.map((item,i)=>plan(item,hints[i])),_retry:[]};
    } else return invalid;
    const batch = await deps.db("begin_quick_group",{...key,_project_id:projectId,...payload});
    if ("execute" in batch) return uncertain;
    if (batch.ok === false || !batch.claims?.length) return view(batch);
    const queue = [...batch.claims];
    let referralAttempted = false;
    // The award RPC is idempotent per account. It runs in its own transaction,
    // after the usage record succeeds, and cannot invalidate a delivered result.
    async function confirmSuccess(group: Group | Failure | DispatchPermit, claim: Claim) {
      if (!deps.onSuccess || referralAttempted || !group.ok || "execute" in group) return;
      const item = group.items[claim.index];
      const input = payload._plan[claim.index];
      if (!input || item?.status !== "succeeded" || item.requestId !== claim.requestId) return;
      referralAttempted = true;
      try { await deps.onSuccess({ input, requestId: claim.requestId }); }
      catch { /* The referral callback does not control quota settlement. */ }
    }
    // Claim once under the profile lock, then do bounded work outside SQL.
    // Every closure carries its own private permit, unavailable on a replay.
    async function worker() {
      for (let claim = queue.shift(); claim; claim = queue.shift()) {
        const input = payload._plan[claim.index];
        let receipt:{status:string;output:string|null} = {status:"failed",output:null};
        if (input && now() - started < 90_000) {
          // A lost start acknowledgement is safe to settle as failed: this
          // worker alone owns the claim and has not invoked the engine yet.
          // An explicit denial may be a replay, so leave that claim alone.
          const permit = await deps.db("start_quick_item", {
            ...key, _request_id: claim.requestId, _attempt_token: claim.attemptToken,
          }).catch(() => null);
          if (permit !== null) {
            if (!permit.ok || !("execute" in permit) || permit.execute !== true) continue;
            try { receipt = await execute({input,requestId:claim.requestId},deps); }
            catch { receipt = {status:"unknown",output:null}; }
          }
        }
        // Repeat only the identical, token-bound transaction on transport loss.
        // A committed result cannot be overwritten or executed a second time.
        const settlement = {
          ...key, _request_id: claim.requestId, _attempt_token: claim.attemptToken,
          _status: receipt.status, _output: receipt.output,
          _recovery_result: receipt.output ? { content: receipt.output } : null,
        };
        const finish = () => deps.db("finish_quick_item", settlement);
        const settled = await finish().catch(finish).catch(() => uncertain);
        if (receipt.status === "succeeded") await confirmSuccess(settled, claim);
      }
    }
    await Promise.all(Array.from({length:Math.min(queue.length,3)},()=>worker()));
    const durable = await read();
    // Even both acknowledgements can go missing after a successful commit.
    if (!referralAttempted && deps.onSuccess) {
      for (const claim of batch.claims) await confirmSuccess(durable, claim);
    }
    return view(durable);
  } catch { return uncertain; }
}
